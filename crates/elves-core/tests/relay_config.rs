use base64::Engine;
use elves_core::relay_config::{
    INSTANCE_MODEL_CATALOG_FILENAME, InstanceApiModelSpec, chatgpt_account_identity_from_home,
    default_api_model_choices, read_instance_model_catalog_specs,
    sync_instance_model_catalog_websockets_in_home, write_instance_model_catalog_to_home,
};
use serde_json::{Value, json};

#[test]
fn instance_model_catalog_roundtrips_and_syncs_websockets() {
    let dir = tempfile::tempdir().unwrap();
    let config_text = format!(
        "model_catalog_json = \"{INSTANCE_MODEL_CATALOG_FILENAME}\"\nmodel_reasoning_effort = \"high\"\n"
    );
    std::fs::write(dir.path().join("config.toml"), &config_text).unwrap();

    let specs = vec![
        InstanceApiModelSpec {
            request_model: "gpt-5.4".to_string(),
            alias: "主力 GPT".to_string(),
            context_window: 1_000_000,
        },
        InstanceApiModelSpec {
            request_model: "claude-opus-4-7".to_string(),
            alias: String::new(),
            context_window: 1_000_000,
        },
    ];
    let filename =
        write_instance_model_catalog_to_home(dir.path(), &config_text, &specs, true).unwrap();
    assert_eq!(filename, INSTANCE_MODEL_CATALOG_FILENAME);

    let read_back = read_instance_model_catalog_specs(dir.path(), &config_text);
    assert_eq!(read_back, specs);

    let raw: Value =
        serde_json::from_str(&std::fs::read_to_string(dir.path().join(filename)).unwrap()).unwrap();
    assert_eq!(raw["models"][0]["prefer_websockets"], true);
    assert_eq!(raw["models"][0]["display_name"], "主力 GPT");

    assert!(sync_instance_model_catalog_websockets_in_home(dir.path(), false).unwrap());
    let updated: Value =
        serde_json::from_str(&std::fs::read_to_string(dir.path().join(filename)).unwrap()).unwrap();
    assert_eq!(updated["models"][0]["prefer_websockets"], false);
    assert!(!sync_instance_model_catalog_websockets_in_home(dir.path(), false).unwrap());
}

#[test]
fn reads_chatgpt_account_identity_from_auth_json_jwt() {
    let dir = tempfile::tempdir().unwrap();
    let payload = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(
        json!({
            "email": "dev@example.com",
            "https://api.openai.com/auth": { "chatgpt_plan_type": "pro" }
        })
        .to_string(),
    );
    let jwt = format!("header.{payload}.sig");
    std::fs::write(
        dir.path().join("auth.json"),
        json!({
            "auth_mode": "chatgpt",
            "tokens": { "id_token": jwt }
        })
        .to_string(),
    )
    .unwrap();

    let (email, plan) = chatgpt_account_identity_from_home(dir.path()).unwrap();
    assert_eq!(email.as_deref(), Some("dev@example.com"));
    assert_eq!(plan.as_deref(), Some("Pro"));
    assert!(!default_api_model_choices("codex").is_empty());
    assert!(!default_api_model_choices("claude").is_empty());
}
