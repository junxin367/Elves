use super::*;

#[test]
fn codex_persistent_sides_default_off_and_preferences_are_instance_scoped() {
    let directory = tempfile::tempdir().unwrap();
    assert!(!persistent_sides_enabled(directory.path(), "codex:local").unwrap());
    crate::storage::test_write(directory.path(), crate::storage::Domain::InstancePreferences,
        r#"{"instances":{"codex:local":{"persistentSideThreads":true},"codex:other":{"persistentSideThreads":false}}}"#).unwrap();
    assert!(persistent_sides_enabled(directory.path(), "codex:local").unwrap());
    assert!(!persistent_sides_enabled(directory.path(), "codex:other").unwrap());
    crate::storage::test_write(
        directory.path(),
        crate::storage::Domain::InstancePreferences,
        r#"{"instances":{"codex:local":{"persistentSideThreads":"true"}}}"#,
    )
    .unwrap();
    assert!(persistent_sides_enabled(directory.path(), "codex:local").is_err());
}

#[test]
fn codex_model_visibility_defaults_to_all_and_preserves_native_catalog() {
    let directory = tempfile::tempdir().unwrap();
    let catalog = json!({"data":[
        {"model":"gpt-5.4","supportedReasoningEfforts":[{"reasoningEffort":"high"}]},
        {"model":"gpt-5.4-mini","supportedReasoningEfforts":[{"reasoningEffort":"medium"}]}],
        "defaultModel":"gpt-5.4","defaultReasoningEffort":"high"});
    let shown =
        decorate_model_visibility(directory.path(), "codex:local", catalog.clone()).unwrap();
    assert_eq!(shown["data"].as_array().unwrap().len(), 2);
    assert_eq!(shown["data"][0]["hiddenByInstance"], false);
    assert_eq!(shown["data"][1]["hiddenByInstance"], false);
    crate::storage::test_write(
        directory.path(),
        crate::storage::Domain::InstancePreferences,
        serde_json::to_string(&json!({"instances":{
            "codex:local":{"hiddenModelIds":["gpt-5.4-mini"]},
            "codex:wsl:ubuntu":{"hiddenModelIds":["gpt-5.4"]}
        }}))
        .unwrap(),
    )
    .unwrap();
    let local =
        decorate_model_visibility(directory.path(), "codex:local", catalog.clone()).unwrap();
    let wsl =
        decorate_model_visibility(directory.path(), "codex:wsl:ubuntu", catalog.clone()).unwrap();
    assert_eq!(local["data"][0]["hiddenByInstance"], false);
    assert_eq!(local["data"][1]["hiddenByInstance"], true);
    assert_eq!(wsl["data"][0]["hiddenByInstance"], true);
    assert_eq!(wsl["data"][1]["hiddenByInstance"], false);
    assert_eq!(local["defaultModel"], "gpt-5.4");
    assert_eq!(
        local["data"][1]["supportedReasoningEfforts"],
        catalog["data"][1]["supportedReasoningEfforts"]
    );
    assert!(
        catalog["data"][1]["hiddenByInstance"].is_null(),
        "原始 Codex 目录缓存不能被展示偏好污染"
    );
}

#[test]
fn claude_model_visibility_defaults_to_all_and_preserves_native_catalog() {
    let directory = tempfile::tempdir().unwrap();
    let catalog = json!({"data":[
        {"model":"first","supportedReasoningEfforts":[{"reasoningEffort":"high"}]},
        {"model":"second","supportedReasoningEfforts":[]}],
        "defaultModel":"first","defaultReasoningEffort":"high"});
    let shown =
        decorate_claude_model_visibility(directory.path(), "claude:wsl:one", catalog.clone())
            .unwrap();
    assert_eq!(shown["data"].as_array().unwrap().len(), 2);
    assert_eq!(shown["data"][0]["hiddenByInstance"], false);
    assert_eq!(shown["data"][1]["hiddenByInstance"], false);
    crate::storage::test_write(
        directory.path(),
        crate::storage::Domain::InstancePreferences,
        serde_json::to_string(&json!({"instances":{
            "claude:wsl:one":{"hiddenModelIds":["first"]},
            "claude:wsl:two":{"hiddenModelIds":["second"]}
        }}))
        .unwrap(),
    )
    .unwrap();
    let one = decorate_claude_model_visibility(directory.path(), "claude:wsl:one", catalog.clone())
        .unwrap();
    let two = decorate_claude_model_visibility(directory.path(), "claude:wsl:two", catalog.clone())
        .unwrap();
    assert_eq!(one["data"][0]["hiddenByInstance"], true);
    assert_eq!(one["data"][1]["hiddenByInstance"], false);
    assert_eq!(two["data"][0]["hiddenByInstance"], false);
    assert_eq!(two["data"][1]["hiddenByInstance"], true);
    assert_eq!(one["defaultModel"], "first");
    assert_eq!(
        one["data"][0]["supportedReasoningEfforts"],
        catalog["data"][0]["supportedReasoningEfforts"]
    );
    assert!(
        catalog["data"][0]["hiddenByInstance"].is_null(),
        "原始目录缓存不能被展示偏好污染"
    );
}

#[test]
fn claude_model_visibility_new_models_show_and_reset_reuses_native_catalog() {
    let directory = tempfile::tempdir().unwrap();
    crate::storage::test_write(
        directory.path(),
        crate::storage::Domain::InstancePreferences,
        r#"{"instances":{"claude:wsl:one":{"hiddenModelIds":["old"]}}}"#,
    )
    .unwrap();
    let catalog = json!({"data":[{"model":"old"},{"model":"new"}],"catalogComplete":true});
    let shown =
        decorate_claude_model_visibility(directory.path(), "claude:wsl:one", catalog.clone())
            .unwrap();
    assert_eq!(shown["data"][0]["hiddenByInstance"], true);
    assert_eq!(shown["data"][1]["hiddenByInstance"], false);
    crate::storage::test_write(
        directory.path(),
        crate::storage::Domain::InstancePreferences,
        r#"{"instances":{"claude:wsl:one":{"hiddenModelIds":[]}}}"#,
    )
    .unwrap();
    let restored =
        decorate_claude_model_visibility(directory.path(), "claude:wsl:one", catalog).unwrap();
    assert!(
        restored["data"]
            .as_array()
            .unwrap()
            .iter()
            .all(|row| row["hiddenByInstance"] == false)
    );
    assert_eq!(restored["catalogComplete"], true);
}

#[test]
fn claude_model_visibility_validates_ids_without_writing_native_settings() {
    assert_eq!(
        hidden_model_ids(&Value::Null).unwrap(),
        Vec::<String>::new()
    );
    assert!(hidden_model_ids(&json!(["model", "model"])).is_err());
    assert!(hidden_model_ids(&json!([""])).is_err());
    assert!(hidden_model_ids(&json!(["bad\nid"])).is_err());
    assert!(hidden_model_ids(&json!(["x".repeat(201)])).is_err());
    assert!(
        hidden_model_ids(&json!(
            (0..513).map(|id| format!("model-{id}")).collect::<Vec<_>>()
        ))
        .is_err()
    );
    let catalog = json!({"data":[{"model":"present"}]});
    assert!(validate_hidden_model_selection(&["present".into()], &[], Some(&catalog)).is_ok());
    assert!(validate_hidden_model_selection(&["unknown".into()], &[], Some(&catalog)).is_err());
    assert!(
        validate_hidden_model_selection(&["retired".into()], &["retired".into()], None).is_ok()
    );
    assert!(validate_hidden_model_selection(&[], &["retired".into()], None).is_ok());
    assert!(
        updated_native(
            "claude",
            "general",
            "{}",
            &json!({"hiddenModelIds":["present"]})
        )
        .is_err()
    );
    assert!(
        updated_native(
            "codex",
            "general",
            "",
            &json!({"hiddenModelIds":["present"]})
        )
        .is_err()
    );
}

#[test]
fn claude_skill_overrides_preserve_states_and_disable_plugin_toggles() {
    let before = "\u{feff}{\r\n  \"skillOverrides\": {\r\n    \"review\": \"name-only\"\r\n  },\r\n  \"model\": \"keep\"\r\n}\r\n";
    let mut inventory = json!({"data":[
        {"id":"claude-skill:review","name":"review","scope":"native"},
        {"id":"claude-skill:plugin-check","name":"plugin-check","scope":"plugin"}
    ]});
    let document = native_document("claude", before).unwrap();
    decorate_claude_skill_inventory(&mut inventory, &document).unwrap();
    assert_eq!(inventory["data"][0]["override"], "name-only");
    assert_eq!(inventory["data"][0]["enabled"], true);
    assert_eq!(inventory["data"][0]["canToggle"], true);
    assert_eq!(inventory["data"][1]["canToggle"], false);
    assert_eq!(
        inventory["data"][1]["readOnlyReason"],
        "插件 Skill 由插件管理"
    );

    let disabled =
        updated_claude_skill_override(before, &json!({"id":"claude-skill:review","enabled":false}))
            .unwrap();
    let disabled_document = native_document("claude", &disabled).unwrap();
    assert_eq!(disabled_document["skillOverrides"]["review"], "off");
    assert_eq!(disabled_document["model"], "keep");
    assert!(disabled.starts_with('\u{feff}'));
    assert!(disabled.contains("\r\n"));

    let restored = updated_claude_skill_override(
        &disabled,
        &json!({"id":"claude-skill:review","enabled":true}),
    )
    .unwrap();
    let restored_document = native_document("claude", &restored).unwrap();
    assert!(restored_document["skillOverrides"].is_null());
    assert_eq!(restored_document["model"], "keep");
    assert!(
        updated_claude_skill_override(
            before,
            &json!({"id":"claude-skill:unknown","enabled":false})
        )
        .is_ok()
    );
    assert!(
        updated_claude_skill_override(before, &json!({"id":"claude-skill:review","enabled":"off"}))
            .is_err()
    );
}

#[test]
fn merged_instance_settings_preserve_extra_and_compaction_native_contracts() {
    let before = "# 保留配置\nmodel = \"old\"\nmodel_reasoning_effort = \"high\"\n[features]\ngoals = true\n";
    // 用户要求移除设置页「实例默认值」，不再允许通过实例设置改写 Codex/Claude 默认模型与默认思考深度。
    assert!(updated_native("codex", "general", before, &json!({"model":"new"})).is_err());
    assert!(
        updated_native(
            "codex",
            "general",
            before,
            &json!({"reasoningEffort":"low"})
        )
        .is_err()
    );
    assert!(
        updated_native(
            "claude",
            "general",
            "{}",
            &json!({"model":"selected-model"})
        )
        .is_err()
    );
    assert!(updated_native("claude", "general", "{}", &json!({"reasoningEffort":"max"})).is_err());
    let updated = updated_native(
        "codex",
        "general",
        before,
        &json!({"reasoningSummary":"detailed","defaultServiceTier":"priority"}),
    )
    .unwrap();
    let saved = native_document("codex", &updated).unwrap();
    assert_eq!(saved["model"], "old");
    assert_eq!(saved["model_reasoning_effort"], "high");
    assert_eq!(saved["model_reasoning_summary"], "detailed");
    assert_eq!(saved["service_tier"], "priority");
    assert_eq!(saved["features"]["goals"], true);
    assert!(updated.contains("# 保留配置"));
    assert!(
        updated_native(
            "codex",
            "general",
            before,
            &json!({"compactionModel":"invented"})
        )
        .is_err()
    );
    assert!(
        updated_native(
            "codex",
            "general",
            before,
            &json!({"autoCompactTokenLimit":600000})
        )
        .is_err()
    );
}

#[test]
fn codex_compaction_prompt_reuses_manager_default_and_respects_native_overrides() {
    let default = elves_core::assets::DEFAULT_COMPACTION_PROMPT;
    let mut params = json!({"config":{"model_reasoning_effort":"high"}});
    apply_codex_compaction_default(&json!({}), &mut params);
    assert_eq!(params["config"]["compact_prompt"], default);
    assert_eq!(params["config"]["model_reasoning_effort"], "high");
    for config in [
        json!({"compact_prompt":"custom"}),
        json!({"experimental_compact_prompt_file":"/fixture/custom.md"}),
        json!({"config":{},"layers":[{"config":{"experimental_compact_prompt_file":"/fixture/project.md"}}]}),
        json!({"config":{"compact_prompt":"effective"},"layers":[]}),
    ] {
        let mut params = json!({"config":{"model_reasoning_effort":"high"}});
        apply_codex_compaction_default(&config, &mut params);
        assert!(params["config"]["compact_prompt"].is_null());
    }
    let before = "\u{feff}# 保留\r\nmodel = \"fixture\" # 模型注释\r\n";
    let saved = updated_native(
        "codex",
        "general",
        before,
        &json!({"compactionPrompt":"第一行\n第二行"}),
    )
    .unwrap();
    assert_eq!(
        native_document("codex", &saved).unwrap()["compact_prompt"],
        "第一行\n第二行"
    );
    let cleared = updated_native(
        "codex",
        "general",
        &saved,
        &json!({"compactionPrompt":null}),
    )
    .unwrap();
    assert!(native_document("codex", &cleared).unwrap()["compact_prompt"].is_null());
    assert!(cleared.contains("# 模型注释"));
    let mut values = json!({});
    let rows = options::append_view("codex", "general", &json!({}), &mut values, &features());
    let prompt = rows
        .iter()
        .find(|row| row["id"] == "compactionPrompt")
        .unwrap();
    assert_eq!(prompt["defaultValue"], default);
    assert_eq!(prompt["readOnly"], false);
}

#[test]
fn claude_compaction_prompt_is_unsupported_and_rejected() {
    let row = unsupported_compaction_prompt_row("");
    assert_eq!(row["id"], "compactionPrompt");
    assert_eq!(row["group"], "缓存与压缩");
    assert_eq!(row["readOnly"], true);
    assert_eq!(row["cliPreview"], "不支持");
    assert_eq!(row["readOnlyReason"], "");
    assert!(
        updated_native(
            "claude",
            "general",
            "{}",
            &json!({"compactionPrompt":"自定义"})
        )
        .is_err()
    );
}

fn features() -> Value {
    json!({
        "local_thread_store_compression":{"stage":"underDevelopment"}
    })
}

#[test]
fn extra_codex_settings_preserve_unrelated_data_comments_and_encoding() {
    let before = "\u{feff}# 保留配置\r\nmodel = \"fixture-model\" # 模型注释\r\n\
            [mcp_servers.fixture]\r\nurl = \"https://fixture.invalid\"\r\n\
            [mcp_servers.fixture.env]\r\nAPI_KEY = \"fixture-secret\"\r\n";
    let first = updated_native(
        "codex",
        "general",
        before,
        &json!({"memories":true,"memoriesAllowTools":false,"maxConcurrentThreads":12}),
    )
    .unwrap();
    let second = updated_native(
        "codex",
        "general",
        &first,
        &json!({"threadStoreCompression":true}),
    )
    .unwrap();
    let after = updated_native(
        "codex",
        "general",
        &second,
        &json!({"reasoningSummary":"detailed","defaultServiceTier":"priority"}),
    )
    .unwrap();
    assert!(after.starts_with('\u{feff}'));
    assert!(after.contains("# 模型注释\r\n"));
    assert!(!after.replace("\r\n", "").contains('\n'));
    let original = native_document("codex", before).unwrap();
    let saved = native_document("codex", &after).unwrap();
    assert_eq!(saved["model"], original["model"]);
    assert_eq!(saved["mcp_servers"], original["mcp_servers"]);
    assert_eq!(saved["agents"]["max_concurrent_threads_per_session"], 12);
    assert_eq!(saved["features"]["memories"], true);
    assert_eq!(saved["memories"]["disable_on_external_context"], true);
    assert_eq!(saved["features"]["local_thread_store_compression"], true);
    assert_eq!(saved["model_reasoning_summary"], "detailed");
    let reset = updated_native(
        "codex",
        "general",
        &after,
        &json!({"memoriesAllowTools":true,"maxConcurrentThreads":null,"threadStoreCompression":null}),
    )
    .unwrap();
    let reset = native_document("codex", &reset).unwrap();
    assert_eq!(reset["memories"]["disable_on_external_context"], false);
    assert!(reset["agents"]["max_concurrent_threads_per_session"].is_null());
    assert!(reset["features"]["local_thread_store_compression"].is_null());
    assert_eq!(reset["mcp_servers"], original["mcp_servers"]);
}

#[test]
fn codex_memories_allow_tools_maps_official_disable_flag_and_cleans_legacy_key() {
    // 默认未配置时允许工具聊天生成记忆。
    let empty = general_view("codex", &json!({})).unwrap();
    assert_eq!(empty["memoriesAllowTools"], true);
    // 兼容旧键 no_memories_if_mcp_or_web_search = true → memoriesAllowTools = false。
    let legacy = general_view(
        "codex",
        &json!({"memories":{"no_memories_if_mcp_or_web_search":true}}),
    )
    .unwrap();
    assert_eq!(legacy["memoriesAllowTools"], false);
    // 写入 memoriesAllowTools = true 时写 disable_on_external_context = false 并清理旧键。
    let before = "[memories]\nno_memories_if_mcp_or_web_search = true\n";
    let updated = updated_native(
        "codex",
        "general",
        before,
        &json!({"memoriesAllowTools":true}),
    )
    .unwrap();
    let doc = native_document("codex", &updated).unwrap();
    assert_eq!(doc["memories"]["disable_on_external_context"], false);
    assert!(doc["memories"]["no_memories_if_mcp_or_web_search"].is_null());
    assert_eq!(
        general_view("codex", &doc).unwrap()["memoriesAllowTools"],
        true
    );
}

#[test]
fn extra_settings_validate_native_capabilities_sections_and_scalar_types() {
    let legacy = json!({"service_tier":"fast"});
    let mut values = json!({});
    options::append_view("codex", "general", &legacy, &mut values, &json!({}));
    assert_eq!(values["defaultServiceTier"], "priority");
    assert_eq!(legacy["service_tier"], "fast");
    let untouched = updated_native(
        "codex",
        "general",
        "service_tier = \"fast\"\n",
        &json!({"reasoningSummary":"detailed"}),
    )
    .unwrap();
    assert_eq!(
        native_document("codex", &untouched).unwrap()["service_tier"],
        "fast"
    );
    let compression_change = json!({"threadStoreCompression":null});
    assert!(
        options::validate_changes("codex", "general", &compression_change, &features()).is_ok()
    );
    assert!(
        options::validate_changes("codex", "general", &compression_change, &json!({})).is_err()
    );
    let removed = json!({"local_thread_store_compression":{"stage":"removed"}});
    assert!(
        options::validate_changes(
            "codex",
            "general",
            &json!({"threadStoreCompression":true}),
            &removed
        )
        .is_err()
    );
    for changes in [
        json!({"maxConcurrentThreads":0}),
        json!({"maxConcurrentThreads":1.5}),
        json!({"chronicle":true}),
        json!({"experimentalContextManagement":true}),
        json!({"generateMemories":true}),
        json!({"useMemories":true}),
        json!({"memoriesAllowTools":"true"}),
        json!({"unknownSetting":true}),
    ] {
        assert!(updated_native("codex", "general", "", &changes).is_err());
    }
    assert!(
        updated_native(
            "codex",
            "general",
            "",
            &json!({"reasoningSummary":"detailed"})
        )
        .is_ok()
    );
    assert!(
        updated_native(
            "codex",
            "general",
            "",
            &json!({"reasoningSummary":"invalid"})
        )
        .is_err()
    );
    assert!(
        updated_native(
            "codex",
            "models",
            "",
            &json!({"reasoningSummary":"detailed"})
        )
        .is_err()
    );
    assert!(
        updated_native(
            "codex",
            "general",
            "",
            &json!({"autoCompactTokenLimit":900000})
        )
        .is_err()
    );
}

#[test]
fn extra_views_expose_only_safe_whitelisted_values_and_deprecated_diagnostics_are_removed() {
    let document = json!({
        "features":{"local_thread_store_compression":"fixture-secret","js_repl":true},
        "personality":"friendly",
        "env":{"API_KEY":"fixture-secret"},
        "mcp_servers":{"fixture":{"http_headers":{"Authorization":"fixture-secret"}}}
    });
    let mut values = general_view("codex", &document).unwrap();
    let rows = options::append_view("codex", "general", &document, &mut values, &features());
    let invalid = rows
        .iter()
        .find(|row| row["id"] == "threadStoreCompression")
        .unwrap();
    assert_eq!(invalid["valueInvalid"], true);
    assert_eq!(invalid["readOnly"], true);
    assert_eq!(invalid["group"], "高级选项");
    assert_eq!(invalid["label"], "压缩本地聊天历史");
    for removed_id in [
        "chronicle",
        "experimentalContextManagement",
        "legacyJsRepl",
        "legacyPersonality",
        "generateMemories",
        "useMemories",
    ] {
        assert!(
            !rows.iter().any(|row| row["id"] == removed_id),
            "{removed_id} 已废弃，不应再出现在实例设置视图中"
        );
    }
    let serialized =
        serde_json::to_string(&json!({"settings":values,"extraSettings":rows})).unwrap();
    assert!(!serialized.contains("fixture-secret"));
    assert!(!serialized.contains("Authorization"));
    assert!(!serialized.contains("API_KEY"));
}

#[test]
fn claude_extra_booleans_roundtrip_without_rewriting_other_native_settings() {
    let original = json!({"model":"opus","env":{"API_KEY":"fixture-secret"},
        "permissions":{"deny":["fixture-command"]},"modelSettings":{"claude-fixture":{"effortLevel":"high"}}});
    let mut text = format!(
        "\u{feff}{}\r\n",
        serde_json::to_string_pretty(&original)
            .unwrap()
            .replace('\n', "\r\n")
    );
    let capabilities = Value::Object(
        CLAUDE_BOOLEAN_OPTIONS
            .iter()
            .map(|key| ((*key).into(), json!(true)))
            .collect(),
    );
    for key in CLAUDE_BOOLEAN_OPTIONS {
        let change = json!({*key:true});
        assert!(options::validate_changes("claude", "general", &change, &capabilities).is_ok());
        assert!(options::validate_changes("claude", "general", &change, &json!({})).is_err());
        text = updated_native("claude", "general", &text, &change).unwrap();
        assert_eq!(native_document("claude", &text).unwrap()[*key], true);
        text = updated_native("claude", "general", &text, &json!({*key:null})).unwrap();
        assert!(native_document("claude", &text).unwrap()[*key].is_null());
        assert!(updated_native("claude", "general", &text, &json!({*key:1})).is_err());
    }
    assert!(text.starts_with('\u{feff}'));
    assert!(!text.replace("\r\n", "").contains('\n'));
    assert_eq!(native_document("claude", &text).unwrap(), original);
}

#[test]
fn claude_deprecated_diagnostics_are_omitted_and_secrets_redacted() {
    let document = json!({"env":{"CLAUDE_CODE_PROMPT_CACHE_TTL":"1h",
        "CLAUDE_CODE_AUTO_COMPACT_WINDOW":"600000","CLAUDE_AUTOCOMPACT_PCT_OVERRIDE":"95",
        "ANTHROPIC_AUTH_TOKEN":"fixture-secret"},
        "modelSettings":{"claude-fixture":{"effortLevel":"xhigh"},"invalid model":{"effortLevel":"fixture-secret"}}});
    let mut values = general_view("claude", &document).unwrap();
    let rows = options::append_view("claude", "general", &document, &mut values, &json!({}));
    assert!(
        rows.iter().all(|row| row["group"] == "高级选项"),
        "Claude 全部额外开关均归入「高级选项」，不再输出「原生配置诊断」"
    );
    assert!(
        !serde_json::to_string(&json!({"values":values,"rows":rows}))
            .unwrap()
            .contains("fixture-secret")
    );
    assert!(
        updated_native(
            "claude",
            "general",
            "{}",
            &json!({"nativeModelEffort:claude-fixture":"max"})
        )
        .is_err()
    );
}

#[test]
fn codex_remote_compaction_v2_and_websocket_rules_enforce_provider_boundaries() {
    // 1. 官方接入无自定义 provider 时 Remote Compaction V2 与 WebSocket 均只读。
    let official = json!({"model":"gpt-5.4"});
    let (rc_val, rc_row) = api_config::codex_remote_compaction_v2_row(&official, false);
    assert_eq!(rc_val, true);
    assert_eq!(rc_row["readOnly"], true);
    assert!(api_config::apply_codex_remote_compaction_v2("model = \"gpt-5.4\"\n", false).is_err());
    let ws_official = api_config::codex_websocket_view(&official, false);
    assert_eq!(ws_official["state"], "official");
    assert_eq!(ws_official["enabled"], true);
    assert_eq!(ws_official["canToggle"], false);
    assert!(api_config::apply_codex_websocket_enabled("model = \"gpt-5.4\"\n", true).is_err());

    // 2. 自定义 provider 切换 Remote Compaction V2 仅修改 provider name。
    let custom_toml = "# 保留注释\nmodel_provider = \"relay\"\n[model_providers.relay]\nname = \"relay\"\nbase_url = \"https://api.example.com/v1\"\n";
    let enabled_toml = api_config::apply_codex_remote_compaction_v2(custom_toml, true).unwrap();
    assert!(enabled_toml.contains("# 保留注释"));
    let enabled_doc = native_document("codex", &enabled_toml).unwrap();
    assert_eq!(enabled_doc["model_providers"]["relay"]["name"], "OpenAI");
    let (rc_on, rc_on_row) = api_config::codex_remote_compaction_v2_row(&enabled_doc, false);
    assert_eq!(rc_on, true);
    assert_eq!(rc_on_row["readOnly"], false);
    let disabled_toml = api_config::apply_codex_remote_compaction_v2(&enabled_toml, false).unwrap();
    let disabled_doc = native_document("codex", &disabled_toml).unwrap();
    assert_eq!(disabled_doc["model_providers"]["relay"]["name"], "relay");

    // 3. 自定义 provider（含本地代理 45221）可直接读写 supports_websockets，不做探测也不封禁。
    let ws_default = api_config::codex_websocket_view(&enabled_doc, false);
    assert_eq!(ws_default["state"], "custom");
    assert_eq!(ws_default["canToggle"], true);
    assert_eq!(ws_default["enabled"], false);
    let ws_on_toml = api_config::apply_codex_websocket_enabled(&enabled_toml, true).unwrap();
    assert!(ws_on_toml.contains("# 保留注释"));
    let ws_on_doc = native_document("codex", &ws_on_toml).unwrap();
    assert_eq!(
        ws_on_doc["model_providers"]["relay"]["supports_websockets"],
        true
    );
    let ws_on_view = api_config::codex_websocket_view(&ws_on_doc, false);
    assert_eq!(ws_on_view["enabled"], true);
    assert_eq!(ws_on_view["canToggle"], true);
    let ws_off_toml = api_config::apply_codex_websocket_enabled(&ws_on_toml, false).unwrap();
    let ws_off_doc = native_document("codex", &ws_off_toml).unwrap();
    assert_eq!(
        ws_off_doc["model_providers"]["relay"]["supports_websockets"],
        false
    );

    // 本地代理（45221）同样直接开关 supports_websockets，adapter 只读实例仅禁用开关。
    let local_proxy_toml = "model_provider = \"relay\"\n[model_providers.relay]\nbase_url = \"http://127.0.0.1:45221/v1\"\nsupports_websockets = true\n";
    let local_proxy_doc = native_document("codex", local_proxy_toml).unwrap();
    let ws_local = api_config::codex_websocket_view(&local_proxy_doc, false);
    assert_eq!(ws_local["state"], "custom");
    assert_eq!(ws_local["canToggle"], true);
    assert_eq!(ws_local["enabled"], true);
    let ws_local_off = api_config::apply_codex_websocket_enabled(local_proxy_toml, false).unwrap();
    let ws_local_off_doc = native_document("codex", &ws_local_off).unwrap();
    assert_eq!(
        ws_local_off_doc["model_providers"]["relay"]["supports_websockets"],
        false
    );
    let ws_readonly = api_config::codex_websocket_view(&local_proxy_doc, true);
    assert_eq!(ws_readonly["canToggle"], false);
}

#[test]
fn instance_api_models_merge_into_claude_catalog_and_codex_catalog_roundtrip() {
    let dir = tempfile::tempdir().unwrap();
    // 1. Claude 自定义 apiModels 合并到模型目录并保留原生能力字段。
    crate::storage::test_write(
        dir.path(),
        crate::storage::Domain::InstancePreferences,
        serde_json::to_string(&json!({
            "instances": {
                "claude:wsl:api": {
                    "apiDisplayName": "我的中转",
                    "apiModels": [
                        {"request": "claude-opus-4-6", "alias": "Opus 4.6 主力", "context": 1000000},
                        {"request": "custom-fast", "alias": "", "context": 200000}
                    ],
                    "hiddenModelIds": ["custom-fast"]
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();
    let native_catalog = json!({
        "data": [
            {"id":"claude-opus-4-6","model":"claude-opus-4-6","displayName":"Claude Opus 4.6",
             "supportedReasoningEfforts":[{"reasoningEffort":"high"},{"reasoningEffort":"max"}]},
            {"id":"custom-fast","model":"custom-fast","displayName":"Custom Fast",
             "supportedReasoningEfforts":[{"reasoningEffort":"high"}]}
        ]
    });
    let decorated = decorate_claude_model_visibility_for_mode(
        dir.path(),
        "claude:wsl:api",
        native_catalog.clone(),
        true,
    )
    .unwrap();
    let rows = decorated["data"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["model"], "claude-opus-4-6");
    assert_eq!(rows[0]["displayName"], "Opus 4.6 主力");
    assert_eq!(rows[0]["contextWindow"], 1_000_000);
    assert_eq!(rows[0]["hiddenByInstance"], false);
    assert_eq!(
        rows[0]["supportedReasoningEfforts"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(rows[1]["model"], "custom-fast");
    assert_eq!(rows[1]["displayName"], "custom-fast");
    assert_eq!(rows[1]["hiddenByInstance"], true);

    // 切回账号模式（is_api_mode = false）时，即使残留旧 apiModels 偏好也不覆盖账号原生目录。
    let account_decorated = decorate_claude_model_visibility_for_mode(
        dir.path(),
        "claude:wsl:api",
        native_catalog,
        false,
    )
    .unwrap();
    let acc_rows = account_decorated["data"].as_array().unwrap();
    assert_eq!(acc_rows[0]["displayName"], "Claude Opus 4.6");
    assert_eq!(acc_rows[1]["displayName"], "Custom Fast");

    // 2. Codex API 模型目录生成与读回，slug 保持实际请求模型，display_name 保存菜单显示名。
    let codex_home = dir.path().join("codex");
    std::fs::create_dir_all(&codex_home).unwrap();
    let specs = vec![
        elves_core::relay_config::InstanceApiModelSpec {
            request_model: "gpt-5.4".into(),
            alias: "GPT-5.4 主力".into(),
            context_window: 1_000_000,
        },
        elves_core::relay_config::InstanceApiModelSpec {
            request_model: "o4-mini".into(),
            alias: String::new(),
            context_window: 200_000,
        },
    ];
    let filename = elves_core::relay_config::write_instance_model_catalog_to_home(
        &codex_home,
        "",
        &specs,
        true,
    )
    .unwrap();
    assert_eq!(filename, "elves-model-catalog.json");
    let config_text = format!("model_catalog_json = \"{filename}\"\n");
    let read_back =
        elves_core::relay_config::read_instance_model_catalog_specs(&codex_home, &config_text);
    assert_eq!(read_back, specs);
    std::fs::write(codex_home.join("config.toml"), &config_text).unwrap();
    assert!(
        elves_core::relay_config::sync_instance_model_catalog_websockets_in_home(
            &codex_home,
            false
        )
        .unwrap()
    );
    let catalog_json: Value =
        serde_json::from_str(&std::fs::read_to_string(codex_home.join(filename)).unwrap()).unwrap();
    assert_eq!(catalog_json["models"][0]["slug"], "gpt-5.4");
    assert_eq!(catalog_json["models"][0]["display_name"], "GPT-5.4 主力");
    assert_eq!(catalog_json["models"][0]["prefer_websockets"], false);
}

#[test]
fn codex_chatgpt_jwt_identity_and_claude_api_config_text_preserve_boundaries() {
    use base64::Engine;
    let dir = tempfile::tempdir().unwrap();
    let header = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(r#"{"alg":"none"}"#);
    let payload = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(
        r#"{"email":"alice@example.com","https://api.openai.com/auth":{"chatgpt_plan_type":"pro"}}"#,
    );
    let jwt = format!("{header}.{payload}.sig");
    std::fs::write(
        dir.path().join("auth.json"),
        serde_json::to_string(&json!({
            "auth_mode": "chatgpt",
            "tokens": { "id_token": jwt }
        }))
        .unwrap(),
    )
    .unwrap();
    let identity =
        elves_core::relay_config::chatgpt_account_identity_from_home(dir.path()).unwrap();
    assert_eq!(
        identity,
        (Some("alice@example.com".into()), Some("Pro".into()))
    );

    // Claude API 设置写入保留其他 env 和设置，支持 4 档固定角色 + 自定义行单表合并落盘至原生 env + modelPicker + availableModels。
    let before = "{\n  \"awaySummaryEnabled\": true,\n  \"model\": \"legacy-removed\",\n  \"env\": {\n    \"ANTHROPIC_API_KEY\": \"legacy-key\",\n    \"ANTHROPIC_SMALL_FAST_MODEL\": \"old-haiku\",\n    \"ANTHROPIC_MODEL\": \"legacy-removed\",\n    \"CLAUDE_CODE_PROMPT_CACHE_TTL\": \"1h\"\n  }\n}\n";
    let cfg = api_config::ClaudeApiConfigPayload {
        url: "https://relay.example.com".into(),
        key: "sk-ant-new".into(),
        auth_mode: "auth_token".into(),
        mappings: vec![
            api_config::ClaudeMappingRow {
                role: "sonnet".into(),
                alias: "GPT 6.1 Sol".into(),
                request: "gpt-6.1-sol".into(),
                supports_1m: true,
            },
            api_config::ClaudeMappingRow {
                role: "opus".into(),
                alias: "Opus 4.7".into(),
                request: "claude-opus-4-7".into(),
                supports_1m: true,
            },
            api_config::ClaudeMappingRow {
                role: "fable".into(),
                alias: String::new(),
                request: String::new(), // 留空自动沿用 Sonnet
                supports_1m: false,
            },
            api_config::ClaudeMappingRow {
                role: "haiku".into(),
                alias: String::new(),
                request: String::new(), // 留空自动沿用 Sonnet
                supports_1m: false,
            },
            api_config::ClaudeMappingRow {
                role: "custom".into(),
                alias: "DeepSeek".into(),
                request: "deepseek-reasoner".into(),
                supports_1m: false,
            },
        ],
    };
    let (change_payload, pref_models, mapping_meta) =
        api_config::resolve_claude_api_plan(&cfg).unwrap();
    assert_eq!(pref_models.len(), 3);
    assert_eq!(pref_models[0].request_model, "gpt-6.1-sol");
    assert_eq!(pref_models[0].context_window, 1_000_000);
    assert_eq!(pref_models[1].request_model, "claude-opus-4-7");
    assert_eq!(pref_models[2].request_model, "deepseek-reasoner");
    assert_eq!(pref_models[2].alias, "DeepSeek");
    assert_eq!(
        mapping_meta["inheritedRoles"],
        json!({"fable": "gpt-6.1-sol[1m]", "haiku": "gpt-6.1-sol[1m]"})
    );

    let after = api_config::update_claude_api_config_text(before, &change_payload).unwrap();
    let doc = native_document("claude", &after).unwrap();
    assert_eq!(doc["awaySummaryEnabled"], true);
    assert_eq!(
        doc["env"]["ANTHROPIC_BASE_URL"],
        "https://relay.example.com"
    );
    assert_eq!(doc["env"]["ANTHROPIC_AUTH_TOKEN"], "sk-ant-new");
    assert!(doc["env"]["ANTHROPIC_API_KEY"].is_null());
    assert!(doc["env"]["ANTHROPIC_SMALL_FAST_MODEL"].is_null());
    assert_eq!(doc["env"]["CLAUDE_CODE_PROMPT_CACHE_TTL"], "1h");
    assert_eq!(
        doc["env"]["ANTHROPIC_DEFAULT_SONNET_MODEL"],
        "gpt-6.1-sol[1m]"
    );
    assert_eq!(
        doc["env"]["ANTHROPIC_DEFAULT_SONNET_MODEL_NAME"],
        "GPT 6.1 Sol"
    );
    assert_eq!(
        doc["env"]["ANTHROPIC_DEFAULT_OPUS_MODEL"],
        "claude-opus-4-7[1m]"
    );
    assert_eq!(doc["env"]["ANTHROPIC_DEFAULT_OPUS_MODEL_NAME"], "Opus 4.7");
    assert_eq!(
        doc["env"]["ANTHROPIC_DEFAULT_FABLE_MODEL"],
        "gpt-6.1-sol[1m]"
    );
    assert_eq!(
        doc["env"]["ANTHROPIC_DEFAULT_HAIKU_MODEL"],
        "gpt-6.1-sol[1m]"
    );
    // 回退模型必须与 modelPicker 的精确 id（含 [1m]）一致，写成裸 id 会让 CLI 多追加一条同名 Custom 行。
    assert_eq!(doc["env"]["ANTHROPIC_MODEL"], "gpt-6.1-sol[1m]");
    assert_eq!(doc["model"], "gpt-6.1-sol[1m]");
    assert_eq!(doc["modelPicker"]["replaceBuiltInOptions"], true);
    let options = doc["modelPicker"]["options"].as_array().unwrap();
    assert_eq!(options.len(), 3);
    assert_eq!(
        options[0],
        json!({"model": "gpt-6.1-sol[1m]", "label": "GPT 6.1 Sol"})
    );
    assert_eq!(
        options[1],
        json!({"model": "claude-opus-4-7[1m]", "label": "Opus 4.7"})
    );
    assert_eq!(
        options[2],
        json!({"model": "deepseek-reasoner", "label": "DeepSeek"})
    );
    assert_eq!(
        doc["availableModels"],
        json!(["gpt-6.1-sol", "claude-opus-4-7", "deepseek-reasoner"])
    );

    // 回读验证：保留留空角色（fable/haiku）的跟随语义，不展开为硬编码，且取消 1M 的模型不再从窗口大小反推勾回。
    let pref_for_read = json!({
        "apiModels": [
            {"request": "claude-sonnet-4-6", "alias": "Sonnet", "context": 1000000}
        ],
        "claudeMappingMeta": mapping_meta
    });
    let (_, _, _, read_rows) = api_config::read_claude_api_state(&doc, &pref_for_read);
    assert_eq!(read_rows[0].request, "gpt-6.1-sol");
    assert_eq!(read_rows[0].supports_1m, true);
    assert_eq!(read_rows[2].role, "fable");
    assert_eq!(read_rows[2].request, "");
    assert_eq!(read_rows[3].role, "haiku");
    assert_eq!(read_rows[3].request, "");

    // 仅原生无 [1m] 后缀时，即使已知模型默认窗口 1M 也不自动勾回 supports_1m，且合并原生 availableModels 避免丢失白名单。
    let non_1m_doc = json!({
        "env": {
            "ANTHROPIC_AUTH_TOKEN": "",
            "ANTHROPIC_API_KEY": "sk-ant-only-key",
            "ANTHROPIC_DEFAULT_SONNET_MODEL": "claude-sonnet-4-6"
        },
        "availableModels": ["claude-sonnet-4-6", "extra-whitelisted-model"]
    });
    let (fallback_url, fallback_key, fallback_mode, merged_rows) =
        api_config::read_claude_api_state(&non_1m_doc, &pref_for_read);
    assert_eq!(fallback_url, "https://api.anthropic.com");
    assert_eq!(fallback_key, "sk-ant-only-key");
    assert_eq!(fallback_mode, "api_key");
    assert_eq!(merged_rows[0].supports_1m, false);
    assert!(
        merged_rows
            .iter()
            .any(|row| row.role == "custom" && row.request == "extra-whitelisted-model")
    );

    // 切换为 api_key 鉴权模式时，写入 ANTHROPIC_API_KEY 并清理 ANTHROPIC_AUTH_TOKEN。
    let mut api_key_cfg = cfg.clone();
    api_key_cfg.auth_mode = "api_key".into();
    let (api_key_change, _, _) = api_config::resolve_claude_api_plan(&api_key_cfg).unwrap();
    let after_key = api_config::update_claude_api_config_text(&after, &api_key_change).unwrap();
    let doc_key = native_document("claude", &after_key).unwrap();
    assert_eq!(doc_key["env"]["ANTHROPIC_API_KEY"], "sk-ant-new");
    assert!(doc_key["env"]["ANTHROPIC_AUTH_TOKEN"].is_null());

    // 装饰目录时兼容原生带 `[1m]` 后缀的模型 ID 匹配已有能力字段，且保留原生 model 执行 ID 避免发送 400。
    let dir2 = tempfile::tempdir().unwrap();
    crate::storage::test_write(
        dir2.path(),
        crate::storage::Domain::InstancePreferences,
        serde_json::to_string(&json!({
            "instances": {
                "claude:wsl:1m": {
                    "apiModels": [
                        {"request": "gpt-6.1-sol", "alias": "GPT 6.1 Sol", "context": 1000000},
                        {"request": "not-in-native-cli", "alias": "幽灵模型", "context": 200000}
                    ]
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();
    let decorated_1m = decorate_claude_model_visibility_for_mode(
        dir2.path(),
        "claude:wsl:1m",
        json!({
            "data": [
                {"id": "gpt-6.1-sol[1m]", "model": "gpt-6.1-sol[1m]", "displayName": "gpt-6.1-sol",
                 "supportedReasoningEfforts": [{"reasoningEffort": "high"}, {"reasoningEffort": "max"}]}
            ]
        }),
        true,
    )
    .unwrap();
    assert_eq!(decorated_1m["data"].as_array().unwrap().len(), 1);
    assert_eq!(decorated_1m["data"][0]["model"], "gpt-6.1-sol[1m]");
    assert_eq!(decorated_1m["data"][0]["displayName"], "GPT 6.1 Sol");
    assert_eq!(decorated_1m["data"][0]["contextWindow"], 1_000_000);
    assert_eq!(
        decorated_1m["data"][0]["supportedReasoningEfforts"]
            .as_array()
            .unwrap()
            .len(),
        2
    );

    // 损坏的 auth.json 拒绝覆写，避免清空原有登录配置。
    let broken_home = tempfile::tempdir().unwrap();
    std::fs::write(broken_home.path().join("auth.json"), "{broken json").unwrap();
    let broken_err =
        api_config::prepare_codex_auth_api_key_bytes(broken_home.path(), "sk-new").unwrap_err();
    assert_eq!(broken_err.status_code(), 422);
}

#[test]
fn claude_api_save_aligns_default_model_ids_with_picker_so_catalog_has_no_duplicate() {
    // 复现截图：model / ANTHROPIC_MODEL 为裸 gpt-6.1-sol，modelPicker 里同一模型是 gpt-6.1-sol[1m]，
    // 原生 CLI 会因此多返回一条裸 id 的 Custom 行。重新保存 API 设置时必须把默认模型对齐到 picker 精确 id。
    let before = r#"{"model":"gpt-6.1-sol","availableModels":["gpt-6.1-sol","gpt-6-astra"],
            "env":{"ANTHROPIC_MODEL":"gpt-6.1-sol","ANTHROPIC_DEFAULT_MODEL":"GPT-6.1-SOL",
            "CLAUDE_CODE_SUBAGENT_MODEL":"gpt-6.1-sol","ANTHROPIC_API_KEY":"old"}}"#;
    let payload = |sol_1m: bool| {
        let cfg = api_config::ClaudeApiConfigPayload {
            url: "https://relay.example.com".into(),
            key: "sk-new".into(),
            auth_mode: "auth_token".into(),
            mappings: vec![
                api_config::ClaudeMappingRow {
                    role: "sonnet".into(),
                    alias: "gpt 6.1 sol".into(),
                    request: "gpt-6.1-sol".into(),
                    supports_1m: sol_1m,
                },
                api_config::ClaudeMappingRow {
                    role: "opus".into(),
                    alias: String::new(),
                    request: "gpt-6-astra".into(),
                    supports_1m: true,
                },
                api_config::ClaudeMappingRow {
                    role: "fable".into(),
                    alias: String::new(),
                    request: String::new(),
                    supports_1m: false,
                },
                api_config::ClaudeMappingRow {
                    role: "haiku".into(),
                    alias: String::new(),
                    request: String::new(),
                    supports_1m: false,
                },
            ],
        };
        api_config::resolve_claude_api_plan(&cfg).unwrap().0
    };
    let on = payload(true);
    assert_eq!(on["fallbackModel"], "gpt-6.1-sol[1m]");
    let aligned = native_document(
        "claude",
        &api_config::update_claude_api_config_text(before, &on).unwrap(),
    )
    .unwrap();
    assert_eq!(aligned["model"], "gpt-6.1-sol[1m]");
    assert_eq!(aligned["env"]["ANTHROPIC_MODEL"], "gpt-6.1-sol[1m]");
    assert_eq!(aligned["env"]["ANTHROPIC_DEFAULT_MODEL"], "gpt-6.1-sol[1m]");
    // 不属于 Elves 管理的子代理模型保持用户原值。
    assert_eq!(aligned["env"]["CLAUDE_CODE_SUBAGENT_MODEL"], "gpt-6.1-sol");
    // 取消 1M 后反向对齐：已有 [1m] 的默认模型改回 picker 的裸 id。
    let off = payload(false);
    assert_eq!(off["fallbackModel"], "gpt-6.1-sol");
    let reverted = native_document(
        "claude",
        &api_config::update_claude_api_config_text(&serde_json::to_string(&aligned).unwrap(), &off)
            .unwrap(),
    )
    .unwrap();
    assert_eq!(reverted["model"], "gpt-6.1-sol");
    assert_eq!(reverted["env"]["ANTHROPIC_MODEL"], "gpt-6.1-sol");
    // 已一致的默认模型不被改写，不在 picker 内的自定义默认模型（白名单内）保持原样。
    let untouched =
        r#"{"model":"gpt-6-astra[1m]","availableModels":["gpt-6.1-sol","gpt-6-astra"]}"#;
    let same = native_document(
        "claude",
        &api_config::update_claude_api_config_text(untouched, &on).unwrap(),
    )
    .unwrap();
    assert_eq!(same["model"], "gpt-6-astra[1m]");
}

#[test]
fn claude_api_model_rows_differing_only_by_1m_suffix_are_listed_once() {
    // 复现截图：原生目录同时有 4 个 [1m] 的 picker 行和 1 个裸 id 的 Custom 行，显示模型列表必须只有 4 条，
    // 被合并的裸 id 记入 equivalentModels，原生 id 与能力字段保持不变。
    let directory = tempfile::tempdir().unwrap();
    crate::storage::test_write(
        directory.path(),
        crate::storage::Domain::InstancePreferences,
        serde_json::to_string(&json!({"instances":{"claude:wsl:dup":{
            "apiModels":[
                {"request":"gpt-6.1-sol","alias":"gpt 6.1 sol","context":1000000},
                {"request":"gpt-6-astra","alias":"gpt-6-astra","context":1000000}],
            "hiddenModelIds":["gpt-6.1-sol"]}}}))
        .unwrap(),
    )
    .unwrap();
    let efforts = json!([{"reasoningEffort":"high"},{"reasoningEffort":"max"}]);
    let native = json!({"data":[
        {"id":"gpt-6.1-sol[1m]","model":"gpt-6.1-sol[1m]","resolvedModel":"gpt-6.1-sol[1m]",
         "displayName":"gpt 6.1 sol","supportedReasoningEfforts":efforts},
        {"id":"gpt-6-astra[1m]","model":"gpt-6-astra[1m]","resolvedModel":"gpt-6-astra[1m]",
         "displayName":"gpt-6-astra","supportedReasoningEfforts":efforts},
        {"id":"gpt-6.1-sol","model":"gpt-6.1-sol","resolvedModel":"gpt-6.1-sol",
         "displayName":"gpt-6.1-sol","supportedReasoningEfforts":efforts}]});
    let shown = decorate_claude_model_visibility_for_mode(
        directory.path(),
        "claude:wsl:dup",
        native.clone(),
        true,
    )
    .unwrap();
    let rows = shown["data"].as_array().unwrap();
    assert_eq!(rows.len(), 2, "同一个模型不能因 [1m] 写法不同列两次");
    assert_eq!(rows[0]["model"], "gpt-6.1-sol[1m]");
    assert_eq!(rows[0]["displayName"], "gpt 6.1 sol");
    assert_eq!(rows[0]["equivalentModels"], json!(["gpt-6.1-sol"]));
    assert_eq!(rows[0]["supportedReasoningEfforts"], efforts);
    assert!(rows[1].get("equivalentModels").is_none());
    // 旧的“隐藏裸 id”偏好只对精确 id 生效，不会把保留下来的 [1m] 行隐藏。
    assert_eq!(rows[0]["hiddenByInstance"], false);
    // 非 API 模式（账号登录）下 Sonnet 与 Sonnet[1m] 是两个不同选择，保持原生目录不合并。
    let official = decorate_claude_model_visibility_for_mode(
        directory.path(),
        "claude:wsl:dup",
        native,
        false,
    )
    .unwrap();
    assert_eq!(official["data"].as_array().unwrap().len(), 3);
}

#[test]
fn antigravity_model_visibility_defaults_and_permission_preferences_are_instance_scoped() {
    let directory = tempfile::tempdir().unwrap();
    crate::storage::test_write(
        directory.path(),
        crate::storage::Domain::InstancePreferences,
        serde_json::to_string(&json!({
            "instances": {
                "antigravity:local": {
                    "defaultModel": "claude-opus-5-5",
                    "defaultReasoningEffort": "high",
                    "hiddenModelIds": ["gpt-oss-120b"],
                    "defaultPermissionMode": "accept-edits"
                },
                "antigravity:wsl:other": {
                    "defaultPermissionMode": "bypassPermissions"
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();
    let catalog = json!({
        "data": [
            {
                "model": "gemini-4-neon",
                "supportedReasoningEfforts": [{"reasoningEffort": "high"}, {"reasoningEffort": "xhigh"}]
            },
            {
                "model": "claude-opus-5-5",
                "supportedReasoningEfforts": [{"reasoningEffort": "medium"}, {"reasoningEffort": "high"}]
            },
            {
                "model": "gpt-oss-120b",
                "supportedReasoningEfforts": [{"reasoningEffort": "medium"}]
            }
        ],
        "defaultModel": "gemini-4-neon",
        "defaultReasoningEffort": "xhigh"
    });
    let local =
        decorate_model_visibility(directory.path(), "antigravity:local", catalog.clone()).unwrap();
    // 移除「实例默认值」后，仅叠加显示模型标记，不再用旧偏好覆盖 ACP 原生 defaultModel / defaultReasoningEffort。
    assert_eq!(local["defaultModel"], "gemini-4-neon");
    assert_eq!(local["defaultReasoningEffort"], "xhigh");
    assert_eq!(local["data"][0]["hiddenByInstance"], false);
    assert_eq!(local["data"][1]["hiddenByInstance"], false);
    assert_eq!(local["data"][2]["hiddenByInstance"], true);

    let other =
        decorate_model_visibility(directory.path(), "antigravity:wsl:other", catalog).unwrap();
    assert_eq!(other["defaultModel"], "gemini-4-neon");
    assert_eq!(other["data"][2]["hiddenByInstance"], false);

    assert_eq!(
        antigravity_default_permission_mode(directory.path(), "antigravity:local").unwrap(),
        "accept-edits"
    );
    assert_eq!(
        antigravity_default_permission_mode(directory.path(), "antigravity:wsl:other").unwrap(),
        "bypassPermissions"
    );
    assert_eq!(
        antigravity_default_permission_mode(directory.path(), "antigravity:wsl:unset").unwrap(),
        "default"
    );
}

#[test]
fn unified_auto_compact_percent_rules_cover_codex_claude_and_antigravity() {
    // 1. 通用校验：三端统一范围 50～98%。
    assert!(validate_auto_compact_percent("codex", &json!(49)).is_err());
    assert_eq!(
        validate_auto_compact_percent("codex", &json!(50)).unwrap(),
        Some(50)
    );
    assert_eq!(
        validate_auto_compact_percent("codex", &json!(98)).unwrap(),
        Some(98)
    );
    assert!(validate_auto_compact_percent("codex", &json!(99)).is_err());
    assert_eq!(
        validate_auto_compact_percent("codex", &Value::Null).unwrap(),
        None
    );

    assert!(validate_auto_compact_percent("claude", &json!(49)).is_err());
    assert_eq!(
        validate_auto_compact_percent("claude", &json!(50)).unwrap(),
        Some(50)
    );
    assert_eq!(
        validate_auto_compact_percent("claude", &json!(98)).unwrap(),
        Some(98)
    );
    assert!(validate_auto_compact_percent("claude", &json!(99)).is_err());

    assert!(validate_auto_compact_percent("antigravity", &json!(49)).is_err());
    assert_eq!(
        validate_auto_compact_percent("antigravity", &json!(50)).unwrap(),
        Some(50)
    );
    assert_eq!(
        validate_auto_compact_percent("antigravity", &json!(98)).unwrap(),
        Some(98)
    );
    assert!(validate_auto_compact_percent("antigravity", &json!(99)).is_err());

    // 2. Codex：按实例模型目录动态换算 model_auto_compact_token_limit，不写死 1M。
    let dir = tempfile::tempdir().unwrap();
    let codex_home = dir.path().join("codex-home");
    std::fs::create_dir_all(&codex_home).unwrap();
    std::fs::write(
        codex_home.join("custom-catalog.json"),
        serde_json::to_string(&json!({
            "models": [
                {"slug": "gpt-6.1-sol", "context_window": 600000, "max_context_window": 600000},
                {"slug": "gpt-6-luna", "context_window": 372000, "max_context_window": 372000}
            ]
        }))
        .unwrap(),
    )
    .unwrap();
    crate::storage::test_write(
        dir.path(),
        crate::storage::Domain::InstancePreferences,
        serde_json::to_string(&json!({
            "instances": {
                "codex:local": { "autoCompactPercent": 85 },
                "antigravity:local": { "autoCompactPercent": 88 }
            }
        }))
        .unwrap(),
    )
    .unwrap();
    let codex_doc = json!({"model_catalog_json": "custom-catalog.json", "model": "gpt-6.1-sol"});
    let mut params_sol = json!({"model": "gpt-6.1-sol"});
    apply_codex_auto_compact(
        dir.path(),
        "codex:local",
        &codex_home,
        &codex_doc,
        Some("gpt-6.1-sol"),
        &mut params_sol,
    );
    assert_eq!(
        params_sol["config"]["model_auto_compact_token_limit"],
        510_000
    );
    let mut params_luna = json!({"model": "gpt-6-luna"});
    apply_codex_auto_compact(
        dir.path(),
        "codex:local",
        &codex_home,
        &codex_doc,
        Some("gpt-6-luna"),
        &mut params_luna,
    );
    assert_eq!(
        params_luna["config"]["model_auto_compact_token_limit"],
        316_200
    );

    // Codex 读取视图：自动压缩阈值输入框左侧不显示预览信息。
    let (v_set, row_set) = codex_auto_compact_row(&json!(85), false).unwrap();
    assert_eq!(v_set, 85);
    assert_eq!(row_set["cliPreview"], "");
    assert_eq!(row_set["unit"], "%");
    let (v_default, row_default) = codex_auto_compact_row(&Value::Null, false).unwrap();
    assert!(v_default.is_null());
    assert_eq!(row_default["cliPreview"], "");
    assert_eq!(row_default["defaultLabel"], "95%");
    // 未设置偏好且 config.toml 无静态 model_auto_compact_token_limit 时，Codex 默认按 95% 下发。
    let mut params_default = json!({"model": "gpt-6.1-sol"});
    apply_codex_auto_compact(
        dir.path(),
        "codex:unset",
        &codex_home,
        &codex_doc,
        Some("gpt-6.1-sol"),
        &mut params_default,
    );
    assert_eq!(
        params_default["config"]["model_auto_compact_token_limit"],
        570_000
    );
    // 未设置偏好但 config.toml 手写静态值时，尊重原生静态值不覆盖。
    let codex_static_doc = json!({"model_catalog_json": "custom-catalog.json", "model": "gpt-6.1-sol", "model_auto_compact_token_limit": 420_000});
    let mut params_static = json!({"model": "gpt-6.1-sol"});
    apply_codex_auto_compact(
        dir.path(),
        "codex:unset",
        &codex_home,
        &codex_static_doc,
        Some("gpt-6.1-sol"),
        &mut params_static,
    );
    assert!(params_static["config"]["model_auto_compact_token_limit"].is_null());

    // 清理 Codex 静态 model_auto_compact_token_limit 时保留注释和无关配置。
    let cleaned = clear_codex_static_auto_compact(
        "# 注释\nmodel = \"gpt-6.1-sol\"\nmodel_auto_compact_token_limit = 900000\n",
    )
    .unwrap();
    assert!(cleaned.contains("# 注释"));
    assert!(
        native_document("codex", &cleaned).unwrap()["model_auto_compact_token_limit"].is_null()
    );

    // 3. Claude：直接读写 settings.json 的 env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE，保留其他 env 键；未填默认 95%。
    let claude_before = "{\n  \"env\": {\n    \"ANTHROPIC_BASE_URL\": \"https://fixture.invalid\",\n    \"CLAUDE_CODE_MAX_CONTEXT_TOKENS\": \"600000\"\n  }\n}\n";
    let claude_saved = updated_native(
        "claude",
        "general",
        claude_before,
        &json!({"autoCompactPercent": 85}),
    )
    .unwrap();
    let claude_doc = native_document("claude", &claude_saved).unwrap();
    assert_eq!(claude_doc["env"]["CLAUDE_AUTOCOMPACT_PCT_OVERRIDE"], "85");
    assert_eq!(
        claude_doc["env"]["ANTHROPIC_BASE_URL"],
        "https://fixture.invalid"
    );
    let (c_val, c_row) = claude_auto_compact_row(&claude_doc);
    assert_eq!(c_val, 85);
    assert_eq!(c_row["cliPreview"], "");
    let (_, c_low_row) =
        claude_auto_compact_row(&json!({"env":{"CLAUDE_AUTOCOMPACT_PCT_OVERRIDE":"40"}}));
    assert_eq!(c_low_row["cliPreview"], "");
    assert_eq!(c_low_row["defaultLabel"], "40%");
    let (_, c_high_row) =
        claude_auto_compact_row(&json!({"env":{"CLAUDE_AUTOCOMPACT_PCT_OVERRIDE":"99"}}));
    assert_eq!(c_high_row["cliPreview"], "");
    assert_eq!(c_high_row["defaultLabel"], "99%");
    let claude_cleared = updated_native(
        "claude",
        "general",
        &claude_saved,
        &json!({"autoCompactPercent": null}),
    )
    .unwrap();
    let claude_cleared_doc = native_document("claude", &claude_cleared).unwrap();
    assert!(claude_cleared_doc["env"]["CLAUDE_AUTOCOMPACT_PCT_OVERRIDE"].is_null());
    assert_eq!(
        claude_cleared_doc["env"]["ANTHROPIC_BASE_URL"],
        "https://fixture.invalid"
    );
    let (c_def_val, c_def_row) = claude_auto_compact_row(&claude_cleared_doc);
    assert!(c_def_val.is_null());
    assert_eq!(c_def_row["cliPreview"], "");
    assert_eq!(c_def_row["defaultLabel"], "95%");
    assert!(
        updated_native(
            "claude",
            "general",
            claude_before,
            &json!({"autoCompactPercent": 49})
        )
        .is_err()
    );
    assert!(
        updated_native(
            "claude",
            "general",
            claude_before,
            &json!({"autoCompactPercent": 99})
        )
        .is_err()
    );
    assert!(
        updated_native(
            "claude",
            "general",
            claude_before,
            &json!({"autoCompactWindow": 600000})
        )
        .is_err()
    );

    // 4. Antigravity：版本 >= 1.5.15 可写，低于 1.5.15 只读；
    // 未设上下文大小时传百分比（默认 95%），设置上下文大小后按 floor(contextWindow * percent / 100) 传入精确 Token 数。
    assert_eq!(parse_semver("1.5.18"), Some((1, 5, 18)));
    assert_eq!(parse_semver("agy v1.5.15-beta.1"), Some((1, 5, 15)));
    assert_eq!(
        antigravity_auto_compact_override(dir.path(), "antigravity:local").unwrap(),
        Some("88%".into())
    );
    assert_eq!(
        antigravity_auto_compact_override(dir.path(), "antigravity:unset").unwrap(),
        Some("95%".into())
    );
    crate::storage::test_write(
        dir.path(),
        crate::storage::Domain::InstancePreferences,
        serde_json::to_string(&json!({
            "instances": {
                "antigravity:with-ctx-default": { "contextWindow": 600_000 },
                "antigravity:with-ctx-pct": { "contextWindow": 600_000, "autoCompactPercent": 95 },
                "antigravity:with-ctx-80": { "contextWindow": 600_000, "autoCompactPercent": 80 }
            }
        }))
        .unwrap(),
    )
    .unwrap();
    assert_eq!(
        antigravity_auto_compact_override(dir.path(), "antigravity:with-ctx-default").unwrap(),
        Some("570000".into())
    );
    assert_eq!(
        antigravity_auto_compact_override(dir.path(), "antigravity:with-ctx-pct").unwrap(),
        Some("570000".into())
    );
    assert_eq!(
        antigravity_auto_compact_override(dir.path(), "antigravity:with-ctx-80").unwrap(),
        Some("480000".into())
    );
    assert_eq!(
        antigravity_context_window(dir.path(), "antigravity:with-ctx-pct").unwrap(),
        Some(600_000)
    );
    let (a_val, a_row) = antigravity_auto_compact_row(&json!(88), &Ok((1, 5, 18))).unwrap();
    assert_eq!(a_val, 88);
    assert_eq!(a_row["readOnly"], false);
    assert_eq!(a_row["cliPreview"], "");
    assert_eq!(a_row["defaultLabel"], "95%");
    let (a_def_val, a_def_row) =
        antigravity_auto_compact_row(&Value::Null, &Ok((1, 5, 18))).unwrap();
    assert!(a_def_val.is_null());
    assert_eq!(a_def_row["cliPreview"], "");
    let (_, a_old) = antigravity_auto_compact_row(&Value::Null, &Ok((1, 5, 14))).unwrap();
    assert_eq!(a_old["readOnly"], true);
    assert!(a_old["readOnlyReason"].as_str().unwrap().contains("1.5.15"));
    assert_eq!(a_old["cliPreview"], "原生默认（随模型）");

    let model_catalog = json!({"data":[
        {"model":"gpt-6.1-sol","displayName":"GPT-6.1 Sol"},
        {"model":"gpt-6.1-terra","displayName":"GPT-6.1 Terra"}
    ]});
    // 未设置过偏好时：开关默认关闭、模型默认跟随会话模型、策略默认「缓存失效使用」。
    let unset_pref = compaction_model_preference(dir.path(), "codex:unset").unwrap();
    assert_eq!(
        unset_pref,
        CompactionModelPreference {
            enabled: false,
            model: None,
            mode: CompactionModelMode::CacheExpired,
        }
    );
    assert_eq!(
        super::compaction_and_context::parse_compaction_model_mode(&json!("")).unwrap(),
        CompactionModelMode::CacheExpired
    );
    let model_row = compaction_model_row(
        Some(&model_catalog),
        false,
        Some("gpt-6.1-sol"),
        CompactionModelMode::CacheExpired,
        false,
        None,
    );
    assert_eq!(model_row["id"], "compactionModel");
    assert_eq!(model_row["label"], "手动压缩模型");
    assert_eq!(model_row["group"], "缓存与压缩");
    assert_eq!(model_row["readOnly"], false);
    assert_eq!(model_row["enabledKey"], "compactionModelEnabled");
    assert_eq!(model_row["enabledValue"], false);
    assert_eq!(model_row["value"], "gpt-6.1-sol");
    assert_eq!(model_row["modeKey"], "compactionModelMode");
    assert_eq!(model_row["modeValue"], "cache_expired");
    assert_eq!(model_row["modeOptions"].as_array().unwrap().len(), 2);
    assert_eq!(model_row["modeOptions"][0]["value"], "cache_expired");
    assert_eq!(
        model_row["modeOptions"][0]["description"],
        "无有效缓存时切换"
    );
    assert_eq!(model_row["modeOptions"][1]["value"], "always");
    assert_eq!(
        model_row["modeOptions"][1]["description"],
        "手动压缩时始终切换"
    );
    assert_eq!(model_row["options"].as_array().unwrap().len(), 3);

    // 压缩模型开关与策略解析：关闭时绝不切换；开启后缓存失效使用仅在 cache_valid == false 时切换；默认使用始终切换；同模型不切换。
    let pref_disabled = CompactionModelPreference {
        enabled: false,
        model: Some("gpt-6.1-sol".into()),
        mode: CompactionModelMode::Always,
    };
    assert_eq!(
        resolve_manual_compaction_model(&pref_disabled, "gpt-6.1-terra", false),
        None
    );
    let pref_expired = CompactionModelPreference {
        enabled: true,
        model: Some("gpt-6.1-sol".into()),
        mode: CompactionModelMode::CacheExpired,
    };
    assert_eq!(
        resolve_manual_compaction_model(&pref_expired, "gpt-6.1-terra", true),
        None
    );
    assert_eq!(
        resolve_manual_compaction_model(&pref_expired, "gpt-6.1-terra", false).as_deref(),
        Some("gpt-6.1-sol")
    );
    assert_eq!(
        resolve_manual_compaction_model(&pref_expired, "gpt-6.1-sol", false),
        None
    );
    let pref_always = CompactionModelPreference {
        enabled: true,
        model: Some("gpt-6.1-sol".into()),
        mode: CompactionModelMode::Always,
    };
    assert!(!pref_disabled.needs_cache_check("gpt-6.1-terra"));
    assert!(!pref_always.needs_cache_check("gpt-6.1-terra"));
    assert!(!pref_expired.needs_cache_check("GPT-6.1-sol"));
    assert!(pref_expired.needs_cache_check("gpt-6.1-terra"));
    assert_eq!(
        resolve_manual_compaction_model(&pref_always, "gpt-6.1-terra", true).as_deref(),
        Some("gpt-6.1-sol")
    );
    // 已有策略在模型切回「跟随会话模型」或关闭开关后仍独立保留，不被重置。
    crate::storage::test_write(
        dir.path(),
        crate::storage::Domain::InstancePreferences,
        serde_json::to_string(&json!({
            "instances": {
                "codex:saved": {
                    "compactionModelEnabled": false,
                    "compactionModelMode": "always"
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();
    let preserved = compaction_model_preference(dir.path(), "codex:saved").unwrap();
    assert!(!preserved.enabled);
    assert_eq!(preserved.model, None);
    assert_eq!(preserved.mode, CompactionModelMode::Always);
    assert!(validate_compaction_model_choice(Some("gpt-6.1-sol"), Some(&model_catalog)).is_ok());
    assert!(validate_compaction_model_choice(Some("unknown-model"), Some(&model_catalog)).is_err());
}

#[test]
fn context_window_and_prompt_cache_ttl_cover_codex_claude_and_antigravity() {
    // 1. Codex 上下文大小读写 config.toml 的 model_context_window，缓存时间标为不支持。
    let before_codex = "\u{feff}# 保留注释\r\nmodel = \"gpt-6.1-sol\"\r\n";
    assert!(
        updated_native(
            "codex",
            "general",
            before_codex,
            &json!({"contextWindow": 10_000})
        )
        .is_err()
    );
    let codex_saved = updated_native(
        "codex",
        "general",
        before_codex,
        &json!({"contextWindow": 600_000}),
    )
    .unwrap();
    assert!(codex_saved.starts_with('\u{feff}'));
    assert!(codex_saved.contains("# 保留注释\r\n"));
    let codex_doc = native_document("codex", &codex_saved).unwrap();
    assert_eq!(codex_doc["model_context_window"], 600_000);
    let (cv, crow) = codex_context_window_row(&codex_doc, false);
    assert_eq!(cv, 600_000);
    assert_eq!(crow["cliPreview"], "600,000");
    assert_eq!(crow["unit"], "TK");
    assert_eq!(crow["readOnly"], false);
    let codex_cleared = updated_native(
        "codex",
        "general",
        &codex_saved,
        &json!({"contextWindow": null}),
    )
    .unwrap();
    let codex_cleared_doc = native_document("codex", &codex_cleared).unwrap();
    assert!(codex_cleared_doc["model_context_window"].is_null());
    // Codex 上下文大小设置页只读 config.toml，不再从模型目录猜值；未配置时与 Claude/AGY 统一展示「原生默认（随模型）」且不填默认输入。
    let (cv_def, crow_def) = codex_context_window_row(&codex_cleared_doc, false);
    assert!(cv_def.is_null());
    assert_eq!(crow_def["cliPreview"], "原生默认（随模型）");
    assert!(crow_def.get("defaultInputValue").is_none());
    assert!(
        updated_native(
            "codex",
            "general",
            before_codex,
            &json!({"promptCacheTtl": "1h"})
        )
        .is_err()
    );

    // 2. Claude 上下文大小读写 env.CLAUDE_CODE_AUTO_COMPACT_WINDOW，缓存时间读写 env.CLAUDE_CODE_PROMPT_CACHE_TTL。
    let before_claude = "{\n  \"promptCacheTtl\": \"5m\",\n  \"env\": {\n    \"ANTHROPIC_BASE_URL\": \"https://fixture.invalid\"\n  }\n}\n";
    let (cl_def_v, cl_def_row) =
        claude_context_window_row(&native_document("claude", before_claude).unwrap());
    assert!(cl_def_v.is_null());
    assert_eq!(cl_def_row["cliPreview"], "原生默认（随模型）");
    assert!(cl_def_row.get("defaultInputValue").is_none());
    assert!(
        updated_native(
            "claude",
            "general",
            before_claude,
            &json!({"contextWindow": 99_999})
        )
        .is_err()
    );
    let claude_ctx_saved = updated_native(
        "claude",
        "general",
        before_claude,
        &json!({"contextWindow": 500_000}),
    )
    .unwrap();
    let claude_ctx_doc = native_document("claude", &claude_ctx_saved).unwrap();
    assert_eq!(
        claude_ctx_doc["env"]["CLAUDE_CODE_AUTO_COMPACT_WINDOW"],
        "500000"
    );
    assert_eq!(
        claude_ctx_doc["env"]["ANTHROPIC_BASE_URL"],
        "https://fixture.invalid"
    );
    let (cl_v, cl_row) = claude_context_window_row(&claude_ctx_doc);
    assert_eq!(cl_v, 500_000);
    assert_eq!(cl_row["cliPreview"], "500,000");
    assert!(cl_row.get("defaultInputValue").is_none());
    assert_eq!(cl_row["unit"], "TK");
    let (_, cl_low_row) =
        claude_context_window_row(&json!({"env":{"CLAUDE_CODE_AUTO_COMPACT_WINDOW":"50000"}}));
    assert_eq!(cl_low_row["cliPreview"], "原生配置：50,000（低于 100,000）");
    let (_, cl_bad_row) =
        claude_context_window_row(&json!({"env":{"CLAUDE_CODE_AUTO_COMPACT_WINDOW":"bad"}}));
    assert_eq!(cl_bad_row["valueInvalid"], true);
    let (_, suffix_row) =
        claude_context_window_row(&json!({"env":{"CLAUDE_CODE_AUTO_COMPACT_WINDOW":"600k"}}));
    assert_eq!(suffix_row["value"], 600_000);
    assert_eq!(parse_claude_token_count(&json!("1m")), Some(1_000_000));
    let claude_ctx_cleared = updated_native(
        "claude",
        "general",
        &claude_ctx_saved,
        &json!({"contextWindow": null}),
    )
    .unwrap();
    assert!(native_document("claude", &claude_ctx_cleared).unwrap()["env"]["CLAUDE_CODE_AUTO_COMPACT_WINDOW"].is_null());

    let claude_ttl_saved = updated_native(
        "claude",
        "general",
        before_claude,
        &json!({"promptCacheTtl": "1h"}),
    )
    .unwrap();
    let claude_ttl_doc = native_document("claude", &claude_ttl_saved).unwrap();
    assert_eq!(claude_ttl_doc["env"]["CLAUDE_CODE_PROMPT_CACHE_TTL"], "1h");
    assert!(
        claude_ttl_doc["promptCacheTtl"].is_null(),
        "写入 env 时须清理顶层旧 promptCacheTtl"
    );
    let (ttl_v, ttl_row) = claude_prompt_cache_ttl_row(&claude_ttl_doc);
    assert_eq!(ttl_v, "1h");
    assert_eq!(ttl_row["readOnly"], false);
    let claude_ttl_cleared = updated_native(
        "claude",
        "general",
        &claude_ttl_saved,
        &json!({"promptCacheTtl": null}),
    )
    .unwrap();
    let claude_ttl_cleared_doc = native_document("claude", &claude_ttl_cleared).unwrap();
    assert!(claude_ttl_cleared_doc["env"]["CLAUDE_CODE_PROMPT_CACHE_TTL"].is_null());
    assert!(claude_ttl_cleared_doc["promptCacheTtl"].is_null());
    assert!(
        updated_native(
            "claude",
            "general",
            before_claude,
            &json!({"promptCacheTtl": "2h"})
        )
        .is_err()
    );
    let (bad_ttl_v, bad_ttl_row) =
        claude_prompt_cache_ttl_row(&json!({"env":{"CLAUDE_CODE_PROMPT_CACHE_TTL":"2h"}}));
    assert!(bad_ttl_v.is_null());
    assert_eq!(bad_ttl_row["readOnly"], true);
    assert_eq!(bad_ttl_row["valueInvalid"], true);

    // 3. Antigravity 上下文大小放开可编辑（对齐 Claude，≥100k TK，需 agy >= 1.5.15），缓存时间仍展示只读「不支持」。
    assert!(validate_context_window("antigravity", &json!(99_999)).is_err());
    assert_eq!(
        validate_context_window("antigravity", &json!(600_000)).unwrap(),
        Some(600_000)
    );
    let (agy_ctx_v, agy_ctx) =
        antigravity_context_window_row(&json!(600_000), &Ok((1, 5, 18))).unwrap();
    assert_eq!(agy_ctx_v, 600_000);
    assert_eq!(agy_ctx["id"], "contextWindow");
    assert_eq!(agy_ctx["readOnly"], false);
    assert_eq!(agy_ctx["unit"], "TK");
    assert_eq!(agy_ctx["min"], 100_000);
    assert_eq!(agy_ctx["max"], 10_000_000);
    assert_eq!(agy_ctx["cliPreview"], "600,000");
    assert_eq!(agy_ctx["defaultLabel"], "原生默认");
    assert!(agy_ctx.get("defaultInputValue").is_none());
    let (agy_ctx_def_v, agy_ctx_def) =
        antigravity_context_window_row(&Value::Null, &Ok((1, 5, 18))).unwrap();
    assert!(agy_ctx_def_v.is_null());
    assert_eq!(agy_ctx_def["cliPreview"], "原生默认（随模型）");
    assert!(agy_ctx_def.get("defaultInputValue").is_none());
    let (_, agy_ctx_old) = antigravity_context_window_row(&Value::Null, &Ok((1, 5, 14))).unwrap();
    assert_eq!(agy_ctx_old["readOnly"], true);
    assert!(
        agy_ctx_old["readOnlyReason"]
            .as_str()
            .unwrap()
            .contains("1.5.15")
    );
    let agy_ttl = unsupported_prompt_cache_ttl_row("");
    assert_eq!(agy_ttl["id"], "promptCacheTtl");
    assert_eq!(agy_ttl["readOnly"], true);
    assert_eq!(agy_ttl["cliPreview"], "不支持");
    assert_eq!(agy_ttl["readOnlyReason"], "");
}

#[test]
fn disable_auto_update_persists_per_backend_without_corrupting_other_keys() {
    // 1. Codex 读写原生 config.toml 的 check_for_update_on_startup（保留注释与其他配置）
    let codex_initial = "# 用户自定义注释\nmodel = \"gpt-5.4\"\n";
    let codex_doc0 = native_document("codex", codex_initial).unwrap();
    assert_eq!(
        general_view("codex", &codex_doc0).unwrap()["disableAutoUpdate"],
        false
    );

    let codex_disabled = updated_native(
        "codex",
        "general",
        codex_initial,
        &json!({"disableAutoUpdate": true}),
    )
    .unwrap();
    assert!(codex_disabled.contains("# 用户自定义注释"));
    assert!(codex_disabled.contains("check_for_update_on_startup = false"));
    let codex_doc1 = native_document("codex", &codex_disabled).unwrap();
    assert_eq!(
        general_view("codex", &codex_doc1).unwrap()["disableAutoUpdate"],
        true
    );

    let codex_enabled = updated_native(
        "codex",
        "general",
        &codex_disabled,
        &json!({"disableAutoUpdate": false}),
    )
    .unwrap();
    assert!(codex_enabled.contains("# 用户自定义注释"));
    assert!(!codex_enabled.contains("check_for_update_on_startup"));
    let codex_doc2 = native_document("codex", &codex_enabled).unwrap();
    assert_eq!(
        general_view("codex", &codex_doc2).unwrap()["disableAutoUpdate"],
        false
    );

    // 2. Claude 读写原生 settings.json 的 env.DISABLE_AUTOUPDATER = "1"（保留其他 env 并在清空时移除空 env）
    let claude_initial = "{\n  \"env\": {\n    \"FOO\": \"bar\"\n  }\n}\n";
    assert_eq!(
        general_view(
            "claude",
            &native_document("claude", claude_initial).unwrap()
        )
        .unwrap()["disableAutoUpdate"],
        false
    );
    let claude_disabled = updated_native(
        "claude",
        "general",
        claude_initial,
        &json!({"disableAutoUpdate": true}),
    )
    .unwrap();
    let claude_doc1 = native_document("claude", &claude_disabled).unwrap();
    assert_eq!(claude_doc1["env"]["DISABLE_AUTOUPDATER"], "1");
    assert_eq!(claude_doc1["env"]["FOO"], "bar");
    assert_eq!(
        general_view("claude", &claude_doc1).unwrap()["disableAutoUpdate"],
        true
    );

    let claude_enabled = updated_native(
        "claude",
        "general",
        &claude_disabled,
        &json!({"disableAutoUpdate": false}),
    )
    .unwrap();
    let claude_doc2 = native_document("claude", &claude_enabled).unwrap();
    assert!(claude_doc2["env"]["DISABLE_AUTOUPDATER"].is_null());
    assert_eq!(claude_doc2["env"]["FOO"], "bar");
    assert_eq!(
        general_view("claude", &claude_doc2).unwrap()["disableAutoUpdate"],
        false
    );

    let claude_only_flag = "{\n  \"env\": {\n    \"DISABLE_AUTOUPDATER\": \"1\"\n  }\n}\n";
    let claude_cleaned = updated_native(
        "claude",
        "general",
        claude_only_flag,
        &json!({"disableAutoUpdate": false}),
    )
    .unwrap();
    assert!(native_document("claude", &claude_cleaned).unwrap()["env"].is_null());
    assert!(
        updated_native(
            "claude",
            "general",
            claude_initial,
            &json!({"disableAutoUpdate": "1"})
        )
        .is_err()
    );

    // 3. Antigravity 禁用自动升级持久化在 InstancePreferences，并供后台调度跳过查询
    let dir = tempfile::tempdir().unwrap();
    assert!(disabled_auto_update_instances(dir.path()).is_empty());
    crate::storage::test_write(
        dir.path(),
        crate::storage::Domain::InstancePreferences,
        r#"{"instances":{"antigravity:local":{"disableAutoUpdate":true},"antigravity:wsl:abc":{"disableAutoUpdate":false}}}"#,
    )
    .unwrap();
    let disabled = disabled_auto_update_instances(dir.path());
    assert!(disabled.contains("antigravity:local"));
    assert!(!disabled.contains("antigravity:wsl:abc"));
}

#[tokio::test]
async fn try_save_compaction_preference_validates_and_persists_all_keys() {
    let (directory, authorization) = crate::tests::harness_fixture().await;
    let instance = "codex:local";
    let catalog = json!({
        "data": [
            {"model": "gpt-6.1-sol"},
            {"model": "gpt-5.4-mini"}
        ]
    });

    let save = async |section: &str, payload: &Value, models: Option<&Value>| {
        let (_, rev) = preferences(directory.path()).unwrap();
        try_save_compaction_preference(
            directory.path(),
            instance,
            section,
            payload.as_object().unwrap(),
            models,
            &rev,
            &authorization,
        )
        .await
    };

    // 三种设置都只能在 general 单独提交。
    for (key, value, message) in [
        (
            "compactionModelEnabled",
            json!(true),
            "手动压缩模型开关需要单独保存",
        ),
        (
            "compactionModel",
            json!("gpt-6.1-sol"),
            "手动压缩模型需要单独保存",
        ),
        (
            "compactionModelMode",
            json!("cache_expired"),
            "手动压缩模型策略需要单独保存",
        ),
    ] {
        for (section, payload) in [
            ("models", json!({key: value})),
            ("general", json!({key: value, "other": 1})),
        ] {
            let err = save(section, &payload, Some(&catalog)).await.unwrap_err();
            assert_eq!(err.status_code(), 400, "payload={payload}");
            assert!(err.message.contains(message), "{}", err.message);
        }
    }
    for (payload, cat, status, expected_msg) in [
        (
            json!({"compactionModelEnabled": "yes"}),
            Some(&catalog),
            400,
            "手动压缩模型开关必须为布尔值",
        ),
        (
            json!({"compactionModel": "gpt-6.1-sol"}),
            None,
            409,
            "尚未取得当前实例的模型目录",
        ),
        (
            json!({"compactionModel": "unknown-model"}),
            Some(&catalog),
            400,
            "不在当前实例的模型目录中",
        ),
        (
            json!({"compactionModelMode": "invalid"}),
            Some(&catalog),
            400,
            "手动压缩模型策略仅支持",
        ),
    ] {
        let err = save("general", &payload, cat).await.unwrap_err();
        assert_eq!(err.status_code(), status, "payload={payload}");
        assert!(
            err.message.contains(expected_msg),
            "expected `{expected_msg}`, got `{}`",
            err.message
        );
    }

    let untouched = save("general", &json!({"unrelated": true}), Some(&catalog))
        .await
        .unwrap();
    assert!(!untouched);

    // 三键独立保存与“跟随会话模型”清空（默认策略为缓存失效使用，显式保存的策略独立保留）
    let success_steps = [
        (
            json!({"compactionModelEnabled": true}),
            true,
            None,
            CompactionModelMode::CacheExpired,
        ),
        (
            json!({"compactionModel": "gpt-6.1-sol"}),
            true,
            Some("gpt-6.1-sol"),
            CompactionModelMode::CacheExpired,
        ),
        (
            json!({"compactionModelMode": "always"}),
            true,
            Some("gpt-6.1-sol"),
            CompactionModelMode::Always,
        ),
        (
            json!({"compactionModel": "session"}),
            true,
            None,
            CompactionModelMode::Always,
        ),
        (
            json!({"compactionModelEnabled": false}),
            false,
            None,
            CompactionModelMode::Always,
        ),
    ];
    for (payload, expected_enabled, expected_model, expected_mode) in success_steps {
        let handled = save("general", &payload, Some(&catalog)).await.unwrap();
        assert!(handled, "payload={payload}");
        let pref = compaction_model_preference(directory.path(), instance).unwrap();
        assert_eq!(pref.enabled, expected_enabled, "payload={payload}");
        assert_eq!(pref.model.as_deref(), expected_model, "payload={payload}");
        assert_eq!(pref.mode, expected_mode, "payload={payload}");
    }
}

#[tokio::test]
async fn save_preferences_patch_respects_expected_and_profile_sync() {
    let (directory, authorization) = crate::tests::harness_fixture().await;
    let instance = "claude:local";

    // 建立激活的 API 接入连接，验证 sync_profile_preference=true/false 差异
    crate::account_profile::sync_api_mode(
        directory.path(),
        instance,
        crate::account_profile::ApiModeSyncInput {
            backend: "claude",
            name: "测试中继".into(),
            base_url: "https://relay.example.com".into(),
            auth_mode: "api_key".into(),
            models: json!([]),
            extra: json!({}),
        },
        None,
    )
    .await;

    // 1. expected=Some(mismatch) 返回 409；expected=Some("") 在 revision 非空时也返回 409
    let (_, rev0) = preferences(directory.path()).unwrap();
    let v_first = json!(200_000);
    save_preferences_patch(
        directory.path(),
        instance,
        &[("contextWindow", &v_first)],
        Some(&rev0),
        true,
        &authorization,
    )
    .await
    .unwrap();
    let (_, rev1) = preferences(directory.path()).unwrap();
    assert!(!rev1.is_empty());

    for bad_expected in ["stale-revision", ""] {
        let err = save_preferences_patch(
            directory.path(),
            instance,
            &[("contextWindow", &json!(300_000))],
            Some(bad_expected),
            true,
            &authorization,
        )
        .await
        .unwrap_err();
        assert_eq!(err.status_code(), 409, "bad_expected={bad_expected:?}");
        assert_eq!(err.message, "实例偏好已变化，请重新读取后再保存");
    }

    let profile_preferences = || {
        let mut records = crate::storage::Database::open(directory.path())
            .unwrap()
            .records_by_instance(crate::storage::Domain::ProfilePreferences, instance)
            .unwrap();
        assert_eq!(records.len(), 1);
        records.pop().unwrap().1
    };
    assert_eq!(profile_preferences()["contextWindow"], 200_000);

    // 2. expected=None & sync_profile_preference=false：跳过前置 expected 比对、支持多键更新与 Null 删除、不覆盖激活方案偏好镜像
    let v_ctx_new = json!(500_000);
    let v_name = json!("新名称");
    let v_null = Value::Null;
    save_preferences_patch(
        directory.path(),
        instance,
        &[
            ("contextWindow", &v_ctx_new),
            ("apiDisplayName", &v_name),
            ("obsoleteKey", &v_null),
        ],
        None,
        false,
        &authorization,
    )
    .await
    .unwrap();

    let (doc, rev2) = preferences(directory.path()).unwrap();
    assert_eq!(doc["instances"][instance]["contextWindow"], 500_000);
    assert_eq!(doc["instances"][instance]["apiDisplayName"], "新名称");
    assert!(doc["instances"][instance].get("obsoleteKey").is_none());

    // sync_profile_preference=false 未改写激活方案的镜像偏好（仍为 200_000）
    assert_eq!(profile_preferences()["contextWindow"], 200_000);

    // 3. Null 删除已有键且 sync_profile_preference=true 同步清除镜像中的 contextWindow
    save_preferences_patch(
        directory.path(),
        instance,
        &[("contextWindow", &v_null)],
        Some(&rev2),
        true,
        &authorization,
    )
    .await
    .unwrap();
    let (doc_after_del, _) = preferences(directory.path()).unwrap();
    assert!(
        doc_after_del["instances"][instance]
            .get("contextWindow")
            .is_none()
    );
    assert!(profile_preferences()["contextWindow"].is_null());
}

#[test]
fn claude_instance_connection_mode_distinguishes_api_and_account() {
    let dir = tempfile::tempdir().unwrap();
    let claude_home = dir.path().join(".claude");
    std::fs::create_dir_all(&claude_home).unwrap();
    let settings_path = claude_home.join("settings.json");

    let mut executables = std::collections::BTreeMap::new();
    executables.insert("claude".to_string(), "claude".to_string());
    let environments = vec![crate::preferences::Environment {
        id: "local".to_string(),
        label: "本机".to_string(),
        distribution: String::new(),
        user: String::new(),
        home: dir.path().to_string_lossy().into_owned(),
        claude_executable: "claude".to_string(),
        executables,
        configured: true,
        error: None,
        codex_home: String::new(),
        claude_home: claude_home.to_string_lossy().into_owned(),
    }];

    // 无 settings.json 视为账号登录模式
    assert!(!is_claude_instance_api_mode(&environments, "claude:local"));
    assert_eq!(
        claude_instance_connection_mode(&environments, "claude:local"),
        "account"
    );

    // 仅普通配置无 API 凭据/端点仍为账号登录模式
    std::fs::write(&settings_path, r#"{"env":{},"model":"claude-sonnet-4-5"}"#).unwrap();
    assert!(!is_claude_instance_api_mode(&environments, "claude:local"));
    assert_eq!(
        claude_instance_connection_mode(&environments, "claude:local"),
        "account"
    );

    // 配置 ANTHROPIC_BASE_URL 识别为 API 接入模式
    std::fs::write(
        &settings_path,
        r#"{"env":{"ANTHROPIC_BASE_URL":"https://proxy.example.com"}}"#,
    )
    .unwrap();
    assert!(is_claude_instance_api_mode(&environments, "claude:local"));
    assert_eq!(
        claude_instance_connection_mode(&environments, "claude:local"),
        "api"
    );

    // 仅配置 ANTHROPIC_AUTH_TOKEN 同样识别为 API 接入模式
    std::fs::write(
        &settings_path,
        r#"{"env":{"ANTHROPIC_AUTH_TOKEN":"sk-test-token"}}"#,
    )
    .unwrap();
    assert!(is_claude_instance_api_mode(&environments, "claude:local"));
    assert_eq!(
        claude_instance_connection_mode(&environments, "claude:local"),
        "api"
    );

    // 清除 API 配置切回账号登录，以及未知实例 ID 均归为 account
    std::fs::write(&settings_path, r#"{"env":{}}"#).unwrap();
    assert_eq!(
        claude_instance_connection_mode(&environments, "claude:local"),
        "account"
    );
    assert_eq!(
        claude_instance_connection_mode(&environments, "claude:wsl:missing"),
        "account"
    );
}

#[tokio::test]
async fn fetch_instance_api_models_validates_inputs_and_fetches_live_upstream_models() {
    use axum::Router;
    use axum::http::{HeaderMap, StatusCode};
    use axum::routing::get;

    // 1) 参数校验：非法 URL、空 Key、非法 Claude authMode 均返回 400
    let bad_url = api_config::fetch_instance_api_models_payload(
        "codex:local",
        "codex",
        &json!({ "url": "ftp://invalid.example.com", "key": "sk-test" }),
    )
    .await
    .unwrap_err();
    assert_eq!(bad_url.status_code(), 400);

    let empty_key = api_config::fetch_instance_api_models_payload(
        "codex:local",
        "codex",
        &json!({ "url": "https://api.example.com/v1", "key": "   " }),
    )
    .await
    .unwrap_err();
    assert_eq!(empty_key.status_code(), 400);

    let bad_auth = api_config::fetch_instance_api_models_payload(
        "claude:local",
        "claude",
        &json!({ "url": "https://api.example.com", "key": "sk-test", "authMode": "basic" }),
    )
    .await
    .unwrap_err();
    assert_eq!(bad_auth.status_code(), 400);

    // 2) 真实 HTTP 上游拉取（Codex Bearer + Claude /anthropic 回退 /models）
    let app = Router::new()
        .route(
            "/v1/models",
            get(|headers: HeaderMap| async move {
                let auth = headers
                    .get("authorization")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or_default();
                if auth != "Bearer sk-live-secret" {
                    return (StatusCode::UNAUTHORIZED, axum::Json(json!({})));
                }
                (
                    StatusCode::OK,
                    axum::Json(json!({
                        "data": [
                            { "id": "gpt-5.4" },
                            { "id": "custom-codex-model", "context_window": 32768 }
                        ]
                    })),
                )
            }),
        )
        .route(
            "/anthropic/v1/models",
            get(|| async { StatusCode::NOT_FOUND }),
        )
        .route("/anthropic/models", get(|| async { StatusCode::NOT_FOUND }));

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let res = api_config::fetch_instance_api_models_payload(
        "claude:local",
        "claude",
        &json!({
            "url": format!("http://{addr}/anthropic"),
            "key": "sk-live-secret",
            "authMode": "api_key"
        }),
    )
    .await
    .expect("应成功从模拟上游拉取模型列表");

    assert_eq!(res["ok"], true);
    assert_eq!(res["backend"], "claude");
    assert_eq!(res["endpoint"], format!("http://{addr}/v1/models"));
    assert_eq!(
        res["models"],
        json!([
            { "model": "gpt-5.4", "context": 1_000_000 },
            { "model": "custom-codex-model", "context": 32_768 }
        ])
    );

    // 3) 鉴权失败返回 502 且不泄露 API Key 明文
    let secret = "sk-never-leak-in-error";
    let err = api_config::fetch_instance_api_models_payload(
        "codex:local",
        "codex",
        &json!({ "url": format!("http://{addr}/v1"), "key": secret }),
    )
    .await
    .unwrap_err();
    assert_eq!(err.status_code(), 502);
    assert!(!err.message.contains(secret));

    server.abort();
}
