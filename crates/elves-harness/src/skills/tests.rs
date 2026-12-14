use std::collections::BTreeMap;

use serde_json::json;

use super::antigravity_junction::{
    AntigravityExcludeOp, ManagedJunctionManifest, ManagedJunctionRecord,
    SkippedJunctionLogTracker, expand_entry_path_key, plan_antigravity_skills_json_update,
};
use super::frontmatter::{parse_skill_frontmatter, split_skill_md, update_skill_md_fields};
use super::link::{
    create_dir_link, ensure_instance_link, is_link_or_reparse, link_points_to,
    remove_instance_entry, remove_link_only, windows_normalized_path_key, windows_path_to_wsl,
};
use super::model::{
    NativeSkillEntry, NativeSkillsSnapshot, SkillBundle, SkillEntry, SkillRegistryDocument,
    compute_bundle_hash, validate_bundle, validate_relative_file_path, validate_skill_id,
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
    let target = crate::extension_store::tests::local_target(
        "claude",
        "Claude",
        super::model::SkillTargetMeta {
            skills_dir_display: claude_skills.to_string_lossy().into_owned(),
            local_skills_dir: claude_skills.clone(),
            config_file_path: None,
            claude_config_dir_override: None,
            reads_agents_skills: false,
            canonical_agents_skills_dir: Some(agents_skills.clone()),
        },
    );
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
    let link_md = crate::extension_store::transport::strip_windows_prefix(
        &link_ext.join("SKILL.md").to_string_lossy(),
    );
    let real_md = crate::extension_store::transport::strip_windows_prefix(
        &real_canon.join("SKILL.md").to_string_lossy(),
    );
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
            crate::extension_store::transport::strip_windows_prefix(&beta_md.to_string_lossy())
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

    let codex_target = crate::extension_store::tests::local_target(
        "codex",
        "Codex",
        super::model::SkillTargetMeta {
            skills_dir_display: agents_skills.to_string_lossy().into_owned(),
            local_skills_dir: codex_skills,
            config_file_path: Some(codex_cfg),
            claude_config_dir_override: None,
            reads_agents_skills: true,
            canonical_agents_skills_dir: Some(agents_skills.clone()),
        },
    );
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

    let agy_target = crate::extension_store::tests::local_target(
        "antigravity",
        "Antigravity",
        super::model::SkillTargetMeta {
            skills_dir_display: agents_skills.to_string_lossy().into_owned(),
            local_skills_dir: agy_skills,
            config_file_path: Some(agy_manifest),
            claude_config_dir_override: None,
            reads_agents_skills: true,
            canonical_agents_skills_dir: Some(agents_skills),
        },
    );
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
    let target = crate::extension_store::tests::local_target(
        "antigravity",
        "Antigravity",
        super::model::SkillTargetMeta {
            skills_dir_display: skills_dir.to_string_lossy().into_owned(),
            local_skills_dir: skills_dir.clone(),
            config_file_path: None,
            claude_config_dir_override: None,
            reads_agents_skills: true,
            canonical_agents_skills_dir: Some(dir.path().join(".agents").join("skills")),
        },
    );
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
    let envs = crate::extension_store::tests::local_and_ubuntu_envs(local_home);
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
    let b_canon_md = crate::extension_store::transport::strip_windows_prefix(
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
    let codex_target = crate::extension_store::tests::local_target(
        "codex",
        "Codex",
        super::model::SkillTargetMeta {
            skills_dir_display: agents_skills.to_string_lossy().into_owned(),
            local_skills_dir: codex_skills,
            config_file_path: Some(codex_cfg),
            claude_config_dir_override: None,
            reads_agents_skills: true,
            canonical_agents_skills_dir: Some(agents_skills.clone()),
        },
    );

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

#[test]
fn antigravity_junction_path_helpers_normalize_and_reject_roots() {
    assert_eq!(
        windows_normalized_path_key(r"\\?\C:\Users\Demo\.local\share\Ego\"),
        "c:/users/demo/.local/share/ego"
    );
    assert_eq!(
        windows_normalized_path_key(r"\??\C:/Users/demo/.local/share/ego"),
        "c:/users/demo/.local/share/ego"
    );
    assert_eq!(windows_normalized_path_key(r"D:\"), "d:/");

    #[cfg(windows)]
    {
        use std::path::Path;

        use super::link::{resolve_link_hop_path, split_resolved_skill_parent};

        let link = Path::new(r"C:\Users\demo\.agents\skills\ego-browser");
        assert_eq!(
            resolve_link_hop_path(link, Path::new(r"\??\C:\Users\demo\ext\ego-browser")),
            Some(std::path::PathBuf::from(r"C:\Users\demo\ext\ego-browser"))
        );
        assert_eq!(
            resolve_link_hop_path(link, Path::new(r"..\..\ext\.\ego-browser")),
            Some(std::path::PathBuf::from(r"C:\Users\demo\ext\ego-browser"))
        );
        assert_eq!(
            resolve_link_hop_path(link, Path::new(r"\shared\skills\ego-browser")),
            Some(std::path::PathBuf::from(r"C:\shared\skills\ego-browser"))
        );
        assert_eq!(
            resolve_link_hop_path(
                link,
                Path::new(r"\??\Volume{12345678-1234-1234-1234-1234567890ab}\")
            ),
            None
        );
        assert_eq!(resolve_link_hop_path(link, Path::new(r"C:rel\skill")), None);

        let split = split_resolved_skill_parent(Path::new(
            r"\\?\C:\Users\demo\.local\share\ego\active_version_dir\ego-skills\ego-browser",
        ))
        .unwrap();
        assert_eq!(
            split.parent_path,
            r"C:\Users\demo\.local\share\ego\active_version_dir\ego-skills"
        );
        assert_eq!(split.folder_name, "ego-browser");

        let root_child = split_resolved_skill_parent(Path::new(r"D:\direct-skill")).unwrap();
        assert_eq!(root_child.parent_path, r"D:\");
        assert_eq!(root_child.folder_name, "direct-skill");

        assert_eq!(
            split_resolved_skill_parent(Path::new(r"D:\")),
            Err("missing_parent_or_root_path")
        );
    }
}

#[test]
fn antigravity_junction_plan_merges_same_parent_handles_alias_and_preserves_manual_entries() {
    let home = std::path::Path::new(r"C:\Users\demo");
    let canonical_root = std::path::Path::new(r"C:\Users\demo\.agents\skills");
    let orig = "\u{feff}{\r\n  \"inherits\": \"./base.json\",\r\n  \"customMeta\": 42,\r\n  \"entries\": [\r\n    {\r\n      \"path\": \"~/.codex/skills\"\r\n    },\r\n    {\r\n      \"path\": \"~/.local/share/manual-all\"\r\n    },\r\n    {\r\n      \"path\": \"C:/Users/Demo/ext/partial\",\r\n      \"include_only\": [\r\n        \"user-only\"\r\n      ]\r\n    }\r\n  ]\r\n}\r\n";

    let mut observed = BTreeMap::new();
    // 1. 同父目录两个技能（其中 my-ego 为异名联接，指向实体目录 ego-browser）
    observed.insert(
        "my-ego".into(),
        ManagedJunctionRecord {
            parent_path: r"C:\Users\demo\.local\share\ego\active_version_dir\ego-skills".into(),
            folder_name: "ego-browser".into(),
        },
    );
    observed.insert(
        "ego-sibling".into(),
        ManagedJunctionRecord {
            parent_path: r"c:/users/demo/.local/share/ego/active_version_dir/ego-skills/".into(),
            folder_name: "alpha-helper".into(),
        },
    );
    // 2. 已被用户手工全目录 `entries`（含 `~` 展开）覆盖 -> 不重复写入、不接管
    observed.insert(
        "covered-manual".into(),
        ManagedJunctionRecord {
            parent_path: r"C:\Users\demo\.local\share\manual-all".into(),
            folder_name: "covered-folder".into(),
        },
    );
    // 3. 用户手工条目 `partial` 仅含 `user-only`，未覆盖 `extra-junc` -> 保留用户条目不动，独立新建托管条目
    observed.insert(
        "extra-junc".into(),
        ManagedJunctionRecord {
            parent_path: r"C:\Users\demo\ext\partial".into(),
            folder_name: "extra-junc".into(),
        },
    );
    // 4. 父目录本身就是 `~/.agents/skills/` -> 官方原生直扫，跳过桥接
    observed.insert(
        "self-agents".into(),
        ManagedJunctionRecord {
            parent_path: r"C:\Users\demo\.agents\skills".into(),
            folder_name: "plain-target".into(),
        },
    );

    let empty_manifest = ManagedJunctionManifest::default();
    let step1 = plan_antigravity_skills_json_update(
        orig,
        AntigravityExcludeOp::Keep,
        &observed,
        &empty_manifest,
        Some(home),
        Some(canonical_root),
    )
    .unwrap();
    let json1 = step1
        .updated_skills_json
        .expect("should add managed entries");
    let manifest1 = step1.updated_manifest.expect("should update manifest");
    assert!(json1.starts_with('\u{feff}'));
    assert!(json1.contains("\r\n"));
    assert!(manifest1.skills.contains_key("my-ego"));
    assert!(manifest1.skills.contains_key("ego-sibling"));
    assert!(manifest1.skills.contains_key("extra-junc"));
    assert!(!manifest1.skills.contains_key("covered-manual"));
    assert!(!manifest1.skills.contains_key("self-agents"));

    let doc1: serde_json::Value =
        serde_json::from_str(json1.trim_start_matches('\u{feff}')).unwrap();
    assert_eq!(doc1["inherits"], json!("./base.json"));
    assert_eq!(doc1["customMeta"], json!(42));
    let entries1 = doc1["entries"].as_array().unwrap();
    // 原 3 条用户手工条目 + 1 条合并后的 ego-skills 托管条目 + 1 条独立 partial 托管条目 = 5 条
    assert_eq!(entries1.len(), 5);
    assert_eq!(entries1[0], json!({ "path": "~/.codex/skills" }));
    assert_eq!(entries1[1], json!({ "path": "~/.local/share/manual-all" }));
    assert_eq!(
        entries1[2],
        json!({ "path": "C:/Users/Demo/ext/partial", "include_only": ["user-only"] })
    );
    // 验证只写官方标准字段 `path` / `include_only`，无任何私有字段，且同父目录去重排序归并
    let ego_entry = entries1
        .iter()
        .find(|e| {
            e["path"]
                .as_str()
                .is_some_and(|p| p.to_ascii_lowercase().contains("active_version_dir"))
        })
        .unwrap();
    assert_eq!(ego_entry.as_object().unwrap().len(), 2);
    assert_eq!(
        ego_entry["include_only"],
        json!(["alpha-helper", "ego-browser"])
    );

    // 幂等零写盘：无变化再次对账返回 (None, None)
    let idempotent = plan_antigravity_skills_json_update(
        &json1,
        AntigravityExcludeOp::Keep,
        &observed,
        &manifest1,
        Some(home),
        Some(canonical_root),
    )
    .unwrap();
    assert!(idempotent.updated_skills_json.is_none());
    assert!(idempotent.updated_manifest.is_none());

    // 异名联接关闭：写入顶层 `exclude: ["my-ego"]` 并从托管条目移除 `ego-browser`，保留同父目录 `alpha-helper`
    let step2 = plan_antigravity_skills_json_update(
        &json1,
        AntigravityExcludeOp::Exclude("my-ego"),
        &observed,
        &manifest1,
        Some(home),
        Some(canonical_root),
    )
    .unwrap();
    let json2 = step2
        .updated_skills_json
        .expect("should exclude and trim include_only");
    let manifest2 = step2
        .updated_manifest
        .expect("should drop my-ego from manifest");
    assert!(!manifest2.skills.contains_key("my-ego"));
    assert!(manifest2.skills.contains_key("ego-sibling"));
    let doc2: serde_json::Value =
        serde_json::from_str(json2.trim_start_matches('\u{feff}')).unwrap();
    assert_eq!(doc2["exclude"], json!(["my-ego"]));
    let ego_entry2 = doc2["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| {
            e["path"]
                .as_str()
                .is_some_and(|p| p.to_ascii_lowercase().contains("active_version_dir"))
        })
        .unwrap();
    assert_eq!(ego_entry2["include_only"], json!(["alpha-helper"]));

    // 重新启用 `my-ego`：清除顶层 `exclude` 并恢复托管 `include_only`
    let step3 = plan_antigravity_skills_json_update(
        &json2,
        AntigravityExcludeOp::Clear("my-ego"),
        &observed,
        &manifest2,
        Some(home),
        Some(canonical_root),
    )
    .unwrap();
    let json3 = step3.updated_skills_json.expect("should restore my-ego");
    let manifest3 = step3.updated_manifest.expect("should re-add my-ego");
    let doc3: serde_json::Value =
        serde_json::from_str(json3.trim_start_matches('\u{feff}')).unwrap();
    assert!(doc3.get("exclude").is_none());
    assert!(manifest3.skills.contains_key("my-ego"));

    // 模拟用户在 Elves 托管条目 `include_only` 中手工追加了 `"manual-extra"`：
    // 删除 `my-ego` 与卸载 `ego-sibling` 后，托管项收回但保留用户手工追加的 `"manual-extra"`。
    let mut doc3_user_edit = doc3.clone();
    for item in doc3_user_edit["entries"].as_array_mut().unwrap() {
        if item["path"]
            .as_str()
            .is_some_and(|p| p.to_ascii_lowercase().contains("active_version_dir"))
        {
            item["include_only"]
                .as_array_mut()
                .unwrap()
                .push(json!("manual-extra"));
        }
    }
    let json3_user = serde_json::to_string_pretty(&doc3_user_edit).unwrap();
    let mut observed_after_uninstall = observed.clone();
    observed_after_uninstall.remove("ego-sibling");
    observed_after_uninstall.remove("extra-junc");
    // `my-ego` 仍在 observed 中（模拟 handle_delete 先清理实例、后删源目录的时序），通过 `Delete("my-ego")` 立即收回
    let step4 = plan_antigravity_skills_json_update(
        &json3_user,
        AntigravityExcludeOp::Delete("my-ego"),
        &observed_after_uninstall,
        &manifest3,
        Some(home),
        Some(canonical_root),
    )
    .unwrap();
    let json4 = step4
        .updated_skills_json
        .expect("should reclaim deleted/uninstalled");
    let manifest4 = step4
        .updated_manifest
        .expect("manifest should become empty");
    assert!(manifest4.skills.is_empty());
    let doc4: serde_json::Value = serde_json::from_str(&json4).unwrap();
    let entries4 = doc4["entries"].as_array().unwrap();
    // `extra-junc` 独立托管条目变空已整条移除，用户手工 `partial` 条目完好保留；
    // `ego-skills` 条目中只剩用户手工追加的 `"manual-extra"`。
    assert_eq!(entries4.len(), 4);
    assert_eq!(
        entries4[2],
        json!({ "path": "C:/Users/Demo/ext/partial", "include_only": ["user-only"] })
    );
    assert_eq!(entries4[3]["include_only"], json!(["manual-extra"]));

    // 多别名指向同一 `(parent, folder)`：关闭其一不移出 `include_only`，全关后整条移除并清理空 `entries` 键
    let mut shared_obs = BTreeMap::new();
    shared_obs.insert(
        "alias-a".into(),
        ManagedJunctionRecord {
            parent_path: r"D:\shared-ext".into(),
            folder_name: "real-skill".into(),
        },
    );
    shared_obs.insert(
        "alias-b".into(),
        ManagedJunctionRecord {
            parent_path: r"D:\shared-ext".into(),
            folder_name: "real-skill".into(),
        },
    );
    let s_add = plan_antigravity_skills_json_update(
        "",
        AntigravityExcludeOp::Keep,
        &shared_obs,
        &ManagedJunctionManifest::default(),
        Some(home),
        Some(canonical_root),
    )
    .unwrap();
    let s_json1 = s_add.updated_skills_json.unwrap();
    let s_man1 = s_add.updated_manifest.unwrap();
    let s_doc1: serde_json::Value = serde_json::from_str(&s_json1).unwrap();
    assert_eq!(s_doc1["entries"][0]["include_only"], json!(["real-skill"]));

    let s_off_a = plan_antigravity_skills_json_update(
        &s_json1,
        AntigravityExcludeOp::Exclude("alias-a"),
        &shared_obs,
        &s_man1,
        Some(home),
        Some(canonical_root),
    )
    .unwrap();
    let s_json2 = s_off_a.updated_skills_json.unwrap();
    let s_man2 = s_off_a.updated_manifest.unwrap();
    let s_doc2: serde_json::Value = serde_json::from_str(&s_json2).unwrap();
    assert_eq!(s_doc2["exclude"], json!(["alias-a"]));
    assert_eq!(
        s_doc2["entries"][0]["include_only"],
        json!(["real-skill"]),
        "alias-b 仍启用时不得移出共享目标目录"
    );

    let s_off_b = plan_antigravity_skills_json_update(
        &s_json2,
        AntigravityExcludeOp::Exclude("alias-b"),
        &shared_obs,
        &s_man2,
        Some(home),
        Some(canonical_root),
    )
    .unwrap();
    let s_json3 = s_off_b.updated_skills_json.unwrap();
    let s_doc3: serde_json::Value = serde_json::from_str(&s_json3).unwrap();
    assert!(
        s_doc3.get("entries").is_none(),
        "最后一个托管条目清空后应整条移除并删除空 entries 键"
    );
    assert_eq!(s_doc3["exclude"], json!(["alias-a", "alias-b"]));

    // 负向边界：非法 JSON / 非对象根 / 非数组 entries 均报错；空白且无外部 Junction 零写盘
    assert!(
        plan_antigravity_skills_json_update(
            "{invalid json",
            AntigravityExcludeOp::Keep,
            &BTreeMap::new(),
            &ManagedJunctionManifest::default(),
            None,
            None,
        )
        .is_err()
    );
    assert!(
        plan_antigravity_skills_json_update(
            "[]",
            AntigravityExcludeOp::Keep,
            &BTreeMap::new(),
            &ManagedJunctionManifest::default(),
            None,
            None,
        )
        .is_err()
    );
    assert!(
        plan_antigravity_skills_json_update(
            r#"{"entries":"not-an-array"}"#,
            AntigravityExcludeOp::Keep,
            &BTreeMap::new(),
            &ManagedJunctionManifest::default(),
            None,
            None,
        )
        .is_err()
    );
    let empty_noop = plan_antigravity_skills_json_update(
        "",
        AntigravityExcludeOp::Keep,
        &BTreeMap::new(),
        &ManagedJunctionManifest::default(),
        None,
        None,
    )
    .unwrap();
    assert!(empty_noop.updated_skills_json.is_none());
    assert!(empty_noop.updated_manifest.is_none());
}

#[cfg(windows)]
#[test]
fn antigravity_junction_windows_real_filesystem_multihop_and_errors() {
    use super::link::{
        create_raw_windows_junction_for_test, is_windows_ntfs_junction,
        resolve_windows_ntfs_junction_parent,
    };

    let dir = tempfile::tempdir().unwrap();
    let agents_skills = dir.path().join(".agents").join("skills");
    std::fs::create_dir_all(&agents_skills).unwrap();

    // 1. 普通实体目录：精确放过
    let plain_bundle = sample_bundle("---\nname: Plain\ndescription: Plain\n---\n\nBody\n", &[]);
    write_canonical_bundle(&agents_skills, "plain-dir", &plain_bundle).unwrap();
    assert!(!is_windows_ntfs_junction(&agents_skills.join("plain-dir")));
    assert_eq!(
        resolve_windows_ntfs_junction_parent(&agents_skills.join("plain-dir")),
        Ok(None)
    );

    // 2. 标准目录符号链接（若当前 Windows 权限允许创建 mklink /D）：精确放过 IO_REPARSE_TAG_SYMLINK
    let symlink_target = dir.path().join("symlink-src").join("std-sym");
    super::registry::write_dir_bundle_atomic(
        &dir.path().join("symlink-src"),
        "std-sym",
        &plain_bundle,
    )
    .unwrap();
    let symlink_path = agents_skills.join("std-sym");
    if std::os::windows::fs::symlink_dir(&symlink_target, &symlink_path).is_ok() {
        assert!(is_link_or_reparse(&symlink_path));
        assert!(
            !is_windows_ntfs_junction(&symlink_path),
            "标准目录符号链接（0xA000000C）不得被误判为 NTFS Directory Junction"
        );
        assert_eq!(
            resolve_windows_ntfs_junction_parent(&symlink_path),
            Ok(None)
        );
    }

    // 3. 复现 ego lite 三层联接链：保留中间 `active_version_dir` 稳定升级联接，严禁击穿为 `0.6.4.33`
    let versioned_root = dir.path().join("app").join("0.6.4.33");
    let versioned_ego_parent = versioned_root.join("ego-skills");
    let ego_bundle = sample_bundle(
        "---\nname: ego-browser\ndescription: Ego Browser\n---\n\nRun ego\n",
        &[],
    );
    super::registry::write_dir_bundle_atomic(&versioned_ego_parent, "ego-browser", &ego_bundle)
        .unwrap();

    let ego_share = dir.path().join(".local").join("share").join("ego");
    std::fs::create_dir_all(&ego_share).unwrap();
    let active_version_dir = ego_share.join("active_version_dir");
    create_raw_windows_junction_for_test(&versioned_root, &active_version_dir).unwrap();

    // 第 1 跳联接指向 `active_version_dir\ego-skills\ego-browser`（字面保留 active_version_dir）
    let mid_ego_link = ego_share.join("ego-skills-entry");
    let target_via_active = active_version_dir.join("ego-skills").join("ego-browser");
    create_raw_windows_junction_for_test(&target_via_active, &mid_ego_link).unwrap();

    // 第 0 跳联接位于 `~/.agents/skills/ego-browser`
    let agents_ego_link = agents_skills.join("ego-browser");
    create_raw_windows_junction_for_test(&mid_ego_link, &agents_ego_link).unwrap();

    assert!(is_windows_ntfs_junction(&agents_ego_link));
    let resolved = resolve_windows_ntfs_junction_parent(&agents_ego_link)
        .unwrap()
        .expect("should resolve multi-hop NTFS Junction");
    assert_eq!(resolved.folder_name, "ego-browser");
    assert_eq!(
        windows_normalized_path_key(&resolved.parent_path),
        windows_normalized_path_key(&active_version_dir.join("ego-skills").to_string_lossy())
    );
    assert!(
        !resolved.parent_path.contains("0.6.4.33"),
        "逐跳解析必须停在首个实体目录，不得用 canonicalize 击穿 active_version_dir：{:?}",
        resolved.parent_path
    );

    // 4. 断链 NTFS Junction -> Err("broken_link")
    let broken_link = agents_skills.join("broken-junc");
    create_raw_windows_junction_for_test(&dir.path().join("missing-target"), &broken_link).unwrap();
    assert_eq!(
        resolve_windows_ntfs_junction_parent(&broken_link),
        Err("broken_link")
    );

    // 5. 缺少 SKILL.md -> Err("missing_skill_md")
    let empty_target = dir.path().join("no-md-parent").join("no-md-skill");
    std::fs::create_dir_all(&empty_target).unwrap();
    let no_md_link = agents_skills.join("no-md-junc");
    create_dir_link(&empty_target, &no_md_link).unwrap();
    assert_eq!(
        resolve_windows_ntfs_junction_parent(&no_md_link),
        Err("missing_skill_md")
    );

    // 6. 循环联接（A -> B -> A）-> Err("cycle_detected")
    let cycle_a = agents_skills.join("cycle-a");
    let cycle_b = dir.path().join("cycle-b");
    create_raw_windows_junction_for_test(&cycle_b, &cycle_a).unwrap();
    create_raw_windows_junction_for_test(&cycle_a, &cycle_b).unwrap();
    assert_eq!(
        resolve_windows_ntfs_junction_parent(&cycle_a),
        Err("cycle_detected")
    );

    // 7. 超过 16 跳限制（17 跳）-> Err("max_hops_exceeded")
    let deep_root = dir.path().join("deep-chain");
    std::fs::create_dir_all(&deep_root).unwrap();
    let deep_real = deep_root.join("real-target");
    super::registry::write_dir_bundle_atomic(&deep_root, "real-target", &plain_bundle).unwrap();
    let mut next_target = deep_real;
    for i in (1..=16).rev() {
        let hop = deep_root.join(format!("hop-{i}"));
        create_raw_windows_junction_for_test(&next_target, &hop).unwrap();
        next_target = hop;
    }
    let deep_start = agents_skills.join("deep-17");
    create_raw_windows_junction_for_test(&next_target, &deep_start).unwrap();
    assert_eq!(
        resolve_windows_ntfs_junction_parent(&deep_start),
        Err("max_hops_exceeded")
    );

    // 显式清理循环联接后再由 tempdir 清理
    let _ = remove_link_only(&cycle_a);
    let _ = remove_link_only(&cycle_b);
}

#[cfg(windows)]
#[tokio::test]
async fn antigravity_junction_windows_sync_reconcile_zero_write_and_recovery() {
    use super::antigravity_junction::{
        load_manifest, manifest_path, reconcile_local_antigravity_junctions_best_effort,
        sync_local_antigravity_skills_sync,
    };
    use super::link::create_raw_windows_junction_for_test;

    let dir = tempfile::tempdir().unwrap();
    let state_dir = dir.path().join("elves-state");
    let fake_home = dir.path().join("fake-home");
    let agents_skills = fake_home.join(".agents").join("skills");
    let gemini_root = fake_home.join(".gemini");
    let skills_json_path = gemini_root.join("config").join("skills.json");
    std::fs::create_dir_all(&agents_skills).unwrap();
    std::fs::create_dir_all(skills_json_path.parent().unwrap()).unwrap();

    // 初始写入含 UTF-8 BOM、CRLF、inherits 与用户手工 `~/.codex/skills` 的 skills.json
    let orig_skills_json = "\u{feff}{\r\n  \"inherits\": \"./corp.json\",\r\n  \"entries\": [\r\n    {\r\n      \"path\": \"~/.codex/skills\"\r\n    }\r\n  ]\r\n}\r\n";
    std::fs::write(&skills_json_path, orig_skills_json).unwrap();

    // 准备 1 个普通目录 + 2 个同父目录外部 Junction（其中一个异名联接，且经 active_version_dir 穿透）
    let plain_bundle = sample_bundle("---\nname: Plain\ndescription: Plain\n---\n\nBody\n", &[]);
    write_canonical_bundle(&agents_skills, "plain-local", &plain_bundle).unwrap();

    let version_v1 = dir.path().join("vendor").join("1.0.0");
    let v1_skills = version_v1.join("skills");
    super::registry::write_dir_bundle_atomic(&v1_skills, "ego-browser", &plain_bundle).unwrap();
    super::registry::write_dir_bundle_atomic(&v1_skills, "helper-real", &plain_bundle).unwrap();

    let active_link = dir.path().join("vendor").join("active_version_dir");
    create_raw_windows_junction_for_test(&version_v1, &active_link).unwrap();

    let ego_via_active = active_link.join("skills").join("ego-browser");
    let helper_via_active = active_link.join("skills").join("helper-real");
    create_raw_windows_junction_for_test(&ego_via_active, &agents_skills.join("ego-browser"))
        .unwrap();
    create_raw_windows_junction_for_test(&helper_via_active, &agents_skills.join("my-helper"))
        .unwrap();

    // 1. 宿主准备前首次幂等对账：应写入归并后的托管 entry 与托管清单
    let changed1 =
        reconcile_local_antigravity_junctions_best_effort(&state_dir, &gemini_root, None).await;
    assert!(changed1, "首次对账应写入新增外部 Junction 托管条目");

    let text1 = std::fs::read_to_string(&skills_json_path).unwrap();
    assert!(text1.starts_with('\u{feff}'));
    assert!(text1.contains("\r\n"));
    let doc1: serde_json::Value =
        serde_json::from_str(text1.trim_start_matches('\u{feff}')).unwrap();
    assert_eq!(doc1["inherits"], json!("./corp.json"));
    let entries1 = doc1["entries"].as_array().unwrap();
    assert_eq!(entries1.len(), 2);
    assert_eq!(entries1[0], json!({ "path": "~/.codex/skills" }));
    assert_eq!(
        entries1[1]["include_only"],
        json!(["ego-browser", "helper-real"])
    );
    assert!(
        entries1[1]["path"]
            .as_str()
            .unwrap()
            .contains("active_version_dir")
    );
    assert!(!entries1[1]["path"].as_str().unwrap().contains("1.0.0"));

    let manifest1 = load_manifest(&state_dir);
    assert_eq!(manifest1.skills.len(), 2);
    assert_eq!(manifest1.skills["my-helper"].folder_name, "helper-real");
    assert!(manifest_path(&state_dir).is_file());

    // 2. 二次幂等对账：无差异必须严格零写盘
    let mtime_before = std::fs::metadata(&skills_json_path)
        .unwrap()
        .modified()
        .unwrap();
    let changed2 =
        reconcile_local_antigravity_junctions_best_effort(&state_dir, &gemini_root, None).await;
    assert!(!changed2, "无差异再次对账必须零写盘返回 false");
    assert_eq!(
        std::fs::metadata(&skills_json_path)
            .unwrap()
            .modified()
            .unwrap(),
        mtime_before
    );
    assert_eq!(std::fs::read_to_string(&skills_json_path).unwrap(), text1);

    // 3. 关闭异名联接 `my-helper`：同时写入顶层 `exclude: ["my-helper"]` 并移出 `helper-real`，保留 `ego-browser`
    let wrote_disable = sync_local_antigravity_skills_sync(
        &state_dir,
        &skills_json_path,
        Some(&agents_skills),
        Some(&fake_home),
        AntigravityExcludeOp::Exclude("my-helper"),
    )
    .unwrap();
    assert!(wrote_disable);
    let text2 = std::fs::read_to_string(&skills_json_path).unwrap();
    let doc2: serde_json::Value =
        serde_json::from_str(text2.trim_start_matches('\u{feff}')).unwrap();
    assert_eq!(doc2["exclude"], json!(["my-helper"]));
    assert_eq!(doc2["entries"][1]["include_only"], json!(["ego-browser"]));
    assert!(!load_manifest(&state_dir).skills.contains_key("my-helper"));

    // 4. 外部卸载 `ego-browser`（只移除 Junction 链接）：对账自动回收并整条删除空托管 entry，保留用户手工条目
    remove_link_only(&agents_skills.join("ego-browser")).unwrap();
    let changed3 =
        reconcile_local_antigravity_junctions_best_effort(&state_dir, &gemini_root, None).await;
    assert!(changed3);
    let text3 = std::fs::read_to_string(&skills_json_path).unwrap();
    let doc3: serde_json::Value =
        serde_json::from_str(text3.trim_start_matches('\u{feff}')).unwrap();
    assert_eq!(doc3["entries"], json!([{ "path": "~/.codex/skills" }]));
    assert!(load_manifest(&state_dir).skills.is_empty());

    // 5. 外部重新安装并指向新父目录 `vendor-v2/ego-v2`：对账自动接入新父目录
    let v2_parent = dir.path().join("vendor-v2");
    super::registry::write_dir_bundle_atomic(&v2_parent, "ego-v2", &plain_bundle).unwrap();
    create_raw_windows_junction_for_test(
        &v2_parent.join("ego-v2"),
        &agents_skills.join("ego-browser"),
    )
    .unwrap();
    let changed4 =
        reconcile_local_antigravity_junctions_best_effort(&state_dir, &gemini_root, None).await;
    assert!(changed4);
    let text4 = std::fs::read_to_string(&skills_json_path).unwrap();
    let doc4: serde_json::Value =
        serde_json::from_str(text4.trim_start_matches('\u{feff}')).unwrap();
    assert_eq!(doc4["entries"].as_array().unwrap().len(), 2);
    assert_eq!(doc4["entries"][1]["include_only"], json!(["ego-v2"]));

    // 6. 用户手改坏 `skills.json` 语法：对账降级放行（返回 false）、不覆盖坏文件、不阻塞
    std::fs::write(&skills_json_path, "{broken-json").unwrap();
    let changed_bad =
        reconcile_local_antigravity_junctions_best_effort(&state_dir, &gemini_root, None).await;
    assert!(!changed_bad);
    assert_eq!(
        std::fs::read_to_string(&skills_json_path).unwrap(),
        "{broken-json"
    );
}

#[test]
fn antigravity_junction_expand_path_folds_dot_segments_and_dedups_skip_logs() {
    let home = std::path::Path::new(r"C:\Users\demo");

    // 1. `~` 展开 + `.` / `..` 词法折叠 + 盘符根与 UNC 根保护（纯字符串跨平台）
    assert_eq!(
        expand_entry_path_key("~/ext/./sub/..", Some(home)),
        "c:/users/demo/ext"
    );
    assert_eq!(
        expand_entry_path_key(r"~\ext\a\..\b\.", Some(home)),
        "c:/users/demo/ext/b"
    );
    assert_eq!(
        expand_entry_path_key(r"C:\ext\a\..\b\", Some(home)),
        "c:/ext/b"
    );
    assert_eq!(
        expand_entry_path_key(r"C:\..\..\foo\.\bar", Some(home)),
        "c:/foo/bar"
    );
    assert_eq!(expand_entry_path_key(r"D:\a\..", Some(home)), "d:/");
    assert_eq!(
        expand_entry_path_key(r"\\?\UNC\Server\Share\a\..\b\.", Some(home)),
        "//server/share/b"
    );
    assert_eq!(
        expand_entry_path_key(r"\\Server\Share\..\..\sub", Some(home)),
        "//server/share/sub"
    );

    // 2. 用户手工条目包含 `~/ext/./sub/..` 或 `C:\ext\a\..\b` 时必须精准识别已覆盖，绝不重复写入
    let manual_skills_json = r#"{
  "entries": [
    { "path": "~/ext/./sub/.." },
    { "path": "C:\\ext\\a\\..\\b", "include_only": ["tool-b"] }
  ]
}
"#;
    let mut observed = BTreeMap::new();
    observed.insert(
        "skill-a".into(),
        ManagedJunctionRecord {
            parent_path: r"C:\Users\demo\ext".into(),
            folder_name: "skill-a".into(),
        },
    );
    observed.insert(
        "skill-b".into(),
        ManagedJunctionRecord {
            parent_path: r"C:\ext\b".into(),
            folder_name: "tool-b".into(),
        },
    );
    let outcome = plan_antigravity_skills_json_update(
        manual_skills_json,
        AntigravityExcludeOp::Keep,
        &observed,
        &ManagedJunctionManifest::default(),
        Some(home),
        None,
    )
    .unwrap();
    assert!(
        outcome.updated_skills_json.is_none(),
        "含 . / .. 的用户手工 entries 已覆盖目标父目录，不得重复写入"
    );
    assert!(outcome.updated_manifest.is_none());

    // 3. 进程内跳过诊断日志去重：同 (skill_id, reason) 只报一次，原因变化重报，恢复后清除记忆
    let mut tracker = SkippedJunctionLogTracker::default();
    let scope = "c:/users/demo/.agents/skills";
    assert_eq!(
        tracker.update_and_collect_new(scope, &[("broken-a".into(), "broken_link")]),
        vec![("broken-a".into(), "broken_link")]
    );
    assert!(
        tracker
            .update_and_collect_new(scope, &[("broken-a".into(), "broken_link")])
            .is_empty(),
        "重复扫描相同跳过原因不得刷屏"
    );
    assert_eq!(
        tracker.update_and_collect_new(scope, &[("broken-a".into(), "missing_skill_md")]),
        vec![("broken-a".into(), "missing_skill_md")],
        "跳过原因发生变化时应重新记录一次"
    );
    assert!(tracker.update_and_collect_new(scope, &[]).is_empty());
    assert_eq!(
        tracker.update_and_collect_new(scope, &[("broken-a".into(), "broken_link")]),
        vec![("broken-a".into(), "broken_link")],
        "恢复正常后再次异常应重新记录"
    );
}

#[cfg(windows)]
#[test]
fn antigravity_junction_manifest_failure_rolls_back_skills_json_or_reports_outcome_unknown() {
    use super::antigravity_junction::{
        manifest_path, sync_local_antigravity_skills_sync,
        sync_local_antigravity_skills_with_hooks_for_test,
        sync_local_antigravity_skills_with_manifest_hook_for_test,
    };
    use super::link::create_raw_windows_junction_for_test;
    use super::model::SkillError;

    let dir = tempfile::tempdir().unwrap();
    let state_dir = dir.path().join("state");
    let fake_home = dir.path().join("home");
    let agents_skills = fake_home.join(".agents").join("skills");
    let gemini_cfg = fake_home.join(".gemini").join("config");
    let skills_json_path = gemini_cfg.join("skills.json");
    std::fs::create_dir_all(&agents_skills).unwrap();
    std::fs::create_dir_all(&gemini_cfg).unwrap();

    let bundle = sample_bundle("---\nname: Ego\ndescription: Ego\n---\n\nBody\n", &[]);
    let ext_parent = dir.path().join("ext-parent");
    super::registry::write_dir_bundle_atomic(&ext_parent, "ego-browser", &bundle).unwrap();
    create_raw_windows_junction_for_test(
        &ext_parent.join("ego-browser"),
        &agents_skills.join("ego-browser"),
    )
    .unwrap();

    // 1. 原 skills.json 已存在，把目标清单路径预先占为不可覆盖的目录 -> manifest 落盘失败后必须将 skills.json 恢复为原文
    let orig_text = "\u{feff}{\r\n  \"inherits\": \"./base.json\"\r\n}\r\n";
    std::fs::write(&skills_json_path, orig_text).unwrap();
    std::fs::create_dir_all(manifest_path(&state_dir)).unwrap();

    let err_existing = sync_local_antigravity_skills_sync(
        &state_dir,
        &skills_json_path,
        Some(&agents_skills),
        Some(&fake_home),
        AntigravityExcludeOp::Keep,
    )
    .unwrap_err();
    assert!(
        !err_existing.outcome_unknown,
        "补偿回滚成功时不应误报 outcomeUnknown"
    );
    assert_eq!(
        std::fs::read_to_string(&skills_json_path).unwrap(),
        orig_text,
        "manifest 写入失败后必须原子回滚 skills.json 原始内容"
    );

    // 2. 原 skills.json 不存在，manifest 落盘失败后必须移除刚创建的新 skills.json
    std::fs::remove_file(&skills_json_path).unwrap();
    let err_missing = sync_local_antigravity_skills_sync(
        &state_dir,
        &skills_json_path,
        Some(&agents_skills),
        Some(&fake_home),
        AntigravityExcludeOp::Keep,
    )
    .unwrap_err();
    assert!(!err_missing.outcome_unknown);
    assert!(
        !skills_json_path.exists(),
        "原 skills.json 不存在时，回滚必须删除刚创建的文件"
    );

    // 3. 仅更新 manifest（skills.json 无变更）且 manifest 写入失败 -> 直接返回明确错误（非 outcomeUnknown）
    let state_only_manifest = dir.path().join("state-only-manifest");
    std::fs::create_dir_all(&state_only_manifest).unwrap();
    let stale_manifest = ManagedJunctionManifest {
        version: 1,
        skills: BTreeMap::from([(
            "gone-skill".into(),
            ManagedJunctionRecord {
                parent_path: r"D:\gone".into(),
                folder_name: "gone-skill".into(),
            },
        )]),
    };
    std::fs::write(
        manifest_path(&state_only_manifest),
        serde_json::to_string_pretty(&stale_manifest).unwrap(),
    )
    .unwrap();
    let empty_agents = dir.path().join("empty-agents");
    std::fs::create_dir_all(&empty_agents).unwrap();
    std::fs::write(&skills_json_path, orig_text).unwrap();
    let err_manifest_only = sync_local_antigravity_skills_with_hooks_for_test(
        &state_only_manifest,
        &skills_json_path,
        Some(&empty_agents),
        Some(&fake_home),
        AntigravityExcludeOp::Keep,
        |_, _| Err(SkillError::new(503, "模拟清单写入失败")),
        |_, _, _, _| panic!("未改写 skills.json 时不应触发回滚"),
    )
    .unwrap_err();
    assert!(!err_manifest_only.outcome_unknown);
    assert_eq!(
        std::fs::read_to_string(&skills_json_path).unwrap(),
        orig_text
    );

    // 4. skills.json 已落盘、manifest 失败且回滚也失败 -> 必须返回 outcome_unknown 强制触发读缓存失效
    let state_rb_fail = dir.path().join("state-rb-fail");
    let err_rb_fail = sync_local_antigravity_skills_with_hooks_for_test(
        &state_rb_fail,
        &skills_json_path,
        Some(&agents_skills),
        Some(&fake_home),
        AntigravityExcludeOp::Keep,
        |_, _| Err(SkillError::new(503, "模拟清单写入失败")),
        |_, _, _, _| Err("模拟回滚失败".into()),
    )
    .unwrap_err();
    assert!(err_rb_fail.outcome_unknown);
    assert_eq!(err_rb_fail.error_code, Some("outcomeUnknown"));

    // 5. 回滚前 `skills.json` 被外部并发修改（已存在场景）：CAS 校验拒绝覆盖外部写入并返回 outcomeUnknown
    let state_ext_conflict = dir.path().join("state-ext-conflict");
    std::fs::write(&skills_json_path, orig_text).unwrap();
    let external_edit = "{\n  \"inherits\": \"./external-concurrent-edit.json\"\n}\n";
    let skills_json_for_closure = skills_json_path.clone();
    let err_ext_existing = sync_local_antigravity_skills_with_manifest_hook_for_test(
        &state_ext_conflict,
        &skills_json_path,
        Some(&agents_skills),
        Some(&fake_home),
        AntigravityExcludeOp::Keep,
        move |_, _| {
            std::fs::write(&skills_json_for_closure, external_edit).unwrap();
            Err(SkillError::new(503, "模拟清单写入失败"))
        },
    )
    .unwrap_err();
    assert!(err_ext_existing.outcome_unknown);
    assert_eq!(err_ext_existing.error_code, Some("outcomeUnknown"));
    assert_eq!(
        std::fs::read_to_string(&skills_json_path).unwrap(),
        external_edit,
        "CAS 回滚必须拒绝覆盖外部并发写入的 skills.json"
    );

    // 6. 回滚前刚新建的 `skills.json` 被外部并发修改（原不存在场景）：CAS 校验拒绝误删并返回 outcomeUnknown
    let state_ext_new_conflict = dir.path().join("state-ext-new-conflict");
    std::fs::remove_file(&skills_json_path).unwrap();
    let skills_json_for_new = skills_json_path.clone();
    let err_ext_new = sync_local_antigravity_skills_with_manifest_hook_for_test(
        &state_ext_new_conflict,
        &skills_json_path,
        Some(&agents_skills),
        Some(&fake_home),
        AntigravityExcludeOp::Keep,
        move |_, _| {
            std::fs::write(&skills_json_for_new, external_edit).unwrap();
            Err(SkillError::new(503, "模拟清单写入失败"))
        },
    )
    .unwrap_err();
    assert!(err_ext_new.outcome_unknown);
    assert_eq!(err_ext_new.error_code, Some("outcomeUnknown"));
    assert_eq!(
        std::fs::read_to_string(&skills_json_path).unwrap(),
        external_edit,
        "新建后遭外部改写的 skills.json 不得被回滚误删"
    );
}

#[cfg(windows)]
#[tokio::test]
async fn antigravity_junction_write_instance_skill_local_integration() {
    use super::antigravity_junction::load_manifest;
    use super::link::create_raw_windows_junction_for_test;
    use super::transport::{SkillSyncAction, write_instance_skill};

    let dir = tempfile::tempdir().unwrap();
    let state_dir = dir.path().join("elves-state");
    let fake_home = dir.path().join("fake-home");
    let agents_skills = fake_home.join(".agents").join("skills");
    let gemini_cfg = fake_home.join(".gemini").join("config");
    let agy_local_skills = gemini_cfg.join("skills");
    let skills_json_path = gemini_cfg.join("skills.json");
    std::fs::create_dir_all(&agents_skills).unwrap();
    std::fs::create_dir_all(&gemini_cfg).unwrap();
    std::fs::write(
        &skills_json_path,
        "{\n  \"entries\": [\n    { \"path\": \"~/.codex/skills\" }\n  ]\n}\n",
    )
    .unwrap();

    // 构造 active_version_dir 下的两个外部 Junction（含异名联接 `my-ego -> ego-browser`）
    let bundle_ego = sample_bundle("---\nname: Ego\ndescription: Ego\n---\n\nRun ego\n", &[]);
    let bundle_extra = sample_bundle(
        "---\nname: Extra\ndescription: Extra\n---\n\nRun extra\n",
        &[],
    );
    let version_dir = dir.path().join("vendor").join("2.0.0");
    let version_skills = version_dir.join("ego-skills");
    super::registry::write_dir_bundle_atomic(&version_skills, "ego-browser", &bundle_ego).unwrap();
    super::registry::write_dir_bundle_atomic(&version_skills, "extra-tool", &bundle_extra).unwrap();
    let active_dir = dir.path().join("vendor").join("active_version_dir");
    create_raw_windows_junction_for_test(&version_dir, &active_dir).unwrap();
    create_raw_windows_junction_for_test(
        &active_dir.join("ego-skills").join("ego-browser"),
        &agents_skills.join("my-ego"),
    )
    .unwrap();
    create_raw_windows_junction_for_test(
        &active_dir.join("ego-skills").join("extra-tool"),
        &agents_skills.join("ego-extra"),
    )
    .unwrap();

    // 使用隔离临时 state_dir 初始化 HarnessController 与本机桌面授权
    let controller = crate::HarnessController::new(state_dir.clone()).unwrap();
    controller.auth.set_desktop_running_for_test(true);
    let device = crate::Device {
        id: "test-desktop".into(),
        name: "Test Desktop".into(),
        token_hash: "test-token-hash".into(),
        created_at_ms: 1,
        expires_at_ms: u64::MAX,
        last_seen_at_ms: 1,
        key_id: crate::desktop::DEVICE_KEY_ID.into(),
        public_origin: None,
        client_id_hash: String::new(),
    };
    controller
        .auth
        .set_desktop_device_for_test(Some(device.clone()))
        .await;
    let auth = controller.authorization(device, Some("skillsSettings"));

    let target = crate::extension_store::tests::local_target(
        "antigravity",
        "Antigravity",
        super::model::SkillTargetMeta {
            skills_dir_display: agents_skills.to_string_lossy().into_owned(),
            local_skills_dir: agy_local_skills,
            config_file_path: Some(skills_json_path.clone()),
            claude_config_dir_override: None,
            reads_agents_skills: true,
            canonical_agents_skills_dir: Some(agents_skills.clone()),
        },
    );

    let (doc, _, resolved_paths) =
        super::registry::scan_canonical_store_with_paths(&agents_skills).unwrap();
    let hint = CanonicalScanHint {
        canonical_root: agents_skills.clone(),
        doc,
        resolved_paths,
    };
    let (rev0, _) = scan_local_instance_with_hint(&target, Some(&hint)).unwrap();

    // 1. 经 write_instance_skill(Link / Clear) 触发同步：合并写入两个外部 Junction 到托管 entries
    let my_ego_dir = agents_skills.join("my-ego");
    let w1 = write_instance_skill(
        &target,
        "my-ego",
        SkillSyncAction::Link {
            canonical_dir: &my_ego_dir,
            skill_name: "Ego",
            converge_local_copy: false,
        },
        &rev0,
        &auth,
        Some(&hint),
    )
    .await
    .unwrap();
    let doc1: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&skills_json_path).unwrap()).unwrap();
    assert_eq!(doc1["entries"].as_array().unwrap().len(), 2);
    assert_eq!(doc1["entries"][0], json!({ "path": "~/.codex/skills" }));
    assert_eq!(
        doc1["entries"][1]["include_only"],
        json!(["ego-browser", "extra-tool"])
    );
    assert!(
        doc1["entries"][1]["path"]
            .as_str()
            .unwrap()
            .contains("active_version_dir")
    );
    assert!(
        !doc1["entries"][1]["path"]
            .as_str()
            .unwrap()
            .contains("2.0.0")
    );
    assert_eq!(load_manifest(&state_dir).skills.len(), 2);

    // 2. 经 write_instance_skill(Disable + write_disable_override=true) 关闭异名联接 `my-ego`：
    //    同时写顶层 exclude 并移出托管 `ego-browser`，保留同父目录 `extra-tool`
    let w2 = write_instance_skill(
        &target,
        "my-ego",
        SkillSyncAction::Disable {
            canonical_dir: Some(&my_ego_dir),
            skill_name: Some("Ego"),
            write_disable_override: true,
        },
        &w1.revision,
        &auth,
        Some(&hint),
    )
    .await
    .unwrap();
    let snap2 = w2.snapshot.as_ref().unwrap();
    assert!(!snap2.entries["my-ego"].enabled);
    assert!(snap2.entries["ego-extra"].enabled);
    let doc2: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&skills_json_path).unwrap()).unwrap();
    assert_eq!(doc2["exclude"], json!(["my-ego"]));
    assert_eq!(doc2["entries"][1]["include_only"], json!(["extra-tool"]));
    assert!(!load_manifest(&state_dir).skills.contains_key("my-ego"));

    // 3. 重新启用 `my-ego`：清除顶层 exclude 并恢复托管 `ego-browser`
    let w3 = write_instance_skill(
        &target,
        "my-ego",
        SkillSyncAction::Link {
            canonical_dir: &my_ego_dir,
            skill_name: "Ego",
            converge_local_copy: false,
        },
        &w2.revision,
        &auth,
        Some(&hint),
    )
    .await
    .unwrap();
    let snap3 = w3.snapshot.as_ref().unwrap();
    assert!(snap3.entries["my-ego"].enabled);
    let doc3: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&skills_json_path).unwrap()).unwrap();
    assert!(doc3.get("exclude").is_none());
    assert_eq!(
        doc3["entries"][1]["include_only"],
        json!(["ego-browser", "extra-tool"])
    );

    // 4. 经 write_instance_skill(Disable + write_disable_override=false) 模拟全局删除前清理：
    //    即便源目录 `~/.agents/skills/my-ego` 尚未移除，也立即从托管 entries 与清单收回且不写 exclude
    let _w4 = write_instance_skill(
        &target,
        "my-ego",
        SkillSyncAction::Disable {
            canonical_dir: Some(&my_ego_dir),
            skill_name: Some("Ego"),
            write_disable_override: false,
        },
        &w3.revision,
        &auth,
        Some(&hint),
    )
    .await
    .unwrap();
    let doc4: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&skills_json_path).unwrap()).unwrap();
    assert!(doc4.get("exclude").is_none());
    assert_eq!(doc4["entries"][1]["include_only"], json!(["extra-tool"]));
    assert!(!load_manifest(&state_dir).skills.contains_key("my-ego"));
    assert!(load_manifest(&state_dir).skills.contains_key("ego-extra"));
}

#[test]
fn walk_skill_dir_entries_handles_metadata_and_read_modes_with_limits() {
    use super::model::{MAX_BUNDLE_BYTES, SkillError};
    use super::registry::walk_skill_dir_entries;

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("demo");
    std::fs::create_dir_all(root.join("sub")).unwrap();
    std::fs::create_dir_all(root.join(".git")).unwrap();
    std::fs::write(root.join("SKILL.md"), b"---\nname: Demo\n---\n").unwrap();
    std::fs::write(root.join("sub").join("a.txt"), b"hello").unwrap();
    std::fs::write(root.join(".git").join("HEAD"), b"ref: main\n").unwrap();
    std::fs::write(root.join(".DS_Store"), b"ignored").unwrap();

    enum Mode {
        FingerprintOnly,
        ReadBytes,
        ReadError,
        ExceedTotalBytes,
    }
    let cases = [
        ("fingerprint", Mode::FingerprintOnly, Ok((2usize, 24u64))),
        ("read_bytes", Mode::ReadBytes, Ok((2usize, 24u64))),
        ("read_err", Mode::ReadError, Err(503u16)),
        ("exceed_total", Mode::ExceedTotalBytes, Err(413u16)),
    ];
    for (label, mode, expected) in cases {
        let mut files: std::collections::BTreeMap<String, Vec<u8>> =
            std::collections::BTreeMap::new();
        let mut total_bytes: u64 = 0;
        let res = walk_skill_dir_entries(
            &root,
            "",
            &mut files,
            &mut total_bytes,
            &mut |rel, path, meta| match mode {
                Mode::FingerprintOnly => Ok((Vec::new(), meta.len())),
                Mode::ReadBytes => {
                    let bytes = std::fs::read(path)
                        .map_err(|_| SkillError::new(503, format!("无法读取 Skill 文件 {rel}")))?;
                    let sz = bytes.len() as u64;
                    Ok((bytes, sz))
                }
                Mode::ReadError => Err(SkillError::new(503, format!("无法读取 Skill 文件 {rel}"))),
                Mode::ExceedTotalBytes => Ok((Vec::new(), MAX_BUNDLE_BYTES as u64 + 1)),
            },
        );
        match expected {
            Ok((exp_count, exp_bytes)) => {
                assert!(res.is_ok(), "{label}: {res:?}");
                assert_eq!(files.len(), exp_count, "{label}");
                assert_eq!(total_bytes, exp_bytes, "{label}");
                assert!(!files.contains_key(".git/HEAD"), "{label}");
                assert!(!files.contains_key(".DS_Store"), "{label}");
                if matches!(mode, Mode::ReadBytes) {
                    assert_eq!(files["sub/a.txt"], b"hello");
                } else {
                    assert!(files["sub/a.txt"].is_empty());
                }
            }
            Err(exp_code) => {
                let err = res.expect_err(label);
                assert_eq!(err.status_code(), exp_code, "{label}");
            }
        }
    }
}
