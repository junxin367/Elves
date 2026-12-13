//! ARCH-R26 共享原语与 R26-Q1～Q4 行为对齐单元测试。

use serde_json::json;

use crate::open_in::{
    CliSessionLaunch, TERMINAL_BUSY_MESSAGE, TERMINAL_EXTERNAL_OCCUPIED_MESSAGE,
    build_local_or_wsl_cli_launch, ensure_terminal_release_allowed, format_cli_window_title,
};
use crate::queue_input::empty_queue_snapshot;
use crate::recent_priority::has_active_visible_queue;
use crate::session_command_guard::{
    probe_external_occupancy_and_reload, reject_mismatched_payload_backend,
};
use crate::session_deletion::is_permanently_deleted_completed_receipt;

#[test]
fn shared_active_queue_and_empty_snapshot_match_all_backends() {
    assert!(!has_active_visible_queue(false, std::iter::empty(), false));
    assert!(has_active_visible_queue(true, ["paused", "sending"], false));
    assert!(!has_active_visible_queue(true, ["queued"], false));
    assert!(has_active_visible_queue(
        false,
        ["editing", "queued"],
        false
    ));
    assert!(!has_active_visible_queue(false, ["editing", ""], false));
    assert!(has_active_visible_queue(false, ["editing", ""], true));
    assert!(!has_active_visible_queue(
        false,
        ["paused", "queued"],
        false
    ));

    let snap = empty_queue_snapshot("sub-1", "ep-1");
    assert_eq!(snap["ok"], true);
    assert_eq!(snap["threadId"], "sub-1");
    assert_eq!(snap["queueEpoch"], "ep-1");
    assert_eq!(snap["queuePaused"], false);
    assert_eq!(snap["queuedMessages"], json!([]));
    assert_eq!(snap["queuedEdits"], json!([]));
}

#[test]
fn open_in_helpers_sanitize_title_validate_launch_and_enforce_release_order() {
    let title = format_cli_window_title("Claude CLI", "你好\n\t世界", "ab");
    assert_eq!(title, "Claude CLI · 你好世界 [ab]");
    let long = "a".repeat(100);
    let clamped = format_cli_window_title("Codex CLI", &long, "1234567890abcdef");
    assert_eq!(
        clamped,
        format!("Codex CLI · {} [12345678]", "a".repeat(80))
    );

    assert!(build_local_or_wsl_cli_launch(true, "relative.exe", "", "", "").is_none());
    assert!(build_local_or_wsl_cli_launch(false, "agy", "Ubuntu", "u", "no-slash").is_none());
    assert!(build_local_or_wsl_cli_launch(false, "agy", "Ubuntu", "u", "/home/u\0bad").is_none());
    match build_local_or_wsl_cli_launch(false, "/usr/bin/agy", "Ubuntu", "u", "/home/u") {
        Some(CliSessionLaunch::Wsl {
            distribution,
            user,
            linux_cwd,
            executable,
        }) => {
            assert_eq!(distribution, "Ubuntu");
            assert_eq!(user, "u");
            assert_eq!(linux_cwd, "/home/u");
            assert_eq!(executable, "/usr/bin/agy");
        }
        other => panic!("expected WSL launch, got {other:?}"),
    }

    assert!(ensure_terminal_release_allowed(false, false).is_ok());
    let ext_err = ensure_terminal_release_allowed(true, true).unwrap_err();
    assert_eq!(ext_err.status_code(), 409);
    assert_eq!(ext_err.message, TERMINAL_EXTERNAL_OCCUPIED_MESSAGE);
    let busy_err = ensure_terminal_release_allowed(false, true).unwrap_err();
    assert_eq!(busy_err.status_code(), 409);
    assert_eq!(busy_err.message, TERMINAL_BUSY_MESSAGE);
}

#[test]
fn permanent_delete_receipt_fast_path_and_antigravity_backend_storage_validation() {
    let receipt = crate::Receipt {
        device_id: "dev-1".into(),
        request_id: "req-1".into(),
        payload_hash: elves_core::sha256_hex("p"),
        created_at_ms: 1,
        state: "completed".into(),
        result: None,
        compacted: false,
    };
    let done = json!({
        "requestId": "req-1",
        "state": "completed",
        "result": {"ok": true, "deleted": true, "status": "permanently_deleted"}
    });
    assert!(is_permanently_deleted_completed_receipt(&receipt, &done));
    let partial = json!({
        "requestId": "req-1",
        "state": "completed",
        "result": {"ok": true, "deleted": true, "status": "partial"}
    });
    assert!(!is_permanently_deleted_completed_receipt(
        &receipt, &partial
    ));

    let bad_store = json!({
        "conversations": {
            "antigravity-abc": {
                "id": "antigravity-abc",
                "backend": "claude",
                "nativeId": "native-1",
                "title": "demo",
                "cwd": "/tmp",
                "linuxCwd": "/tmp",
                "config": {
                    "distribution": "",
                    "user": "",
                    "executable": ""
                },
                "createdAt": 1,
                "updatedAt": 1
            }
        }
    });
    assert!(crate::antigravity::validate_storage(&bad_store).is_err());
}

#[tokio::test]
async fn command_guard_rejects_mismatched_backend_and_reloads_after_occupancy_check() {
    let mut exists_called = false;
    let err = reject_mismatched_payload_backend(
        &json!({"threadId": "antigravity-1", "backend": "claude"}),
        "antigravity",
        "已创建的 Antigravity 会话不能切换后端",
        || {
            exists_called = true;
            async { Ok(()) }
        },
    )
    .await
    .unwrap_err();
    assert!(exists_called);
    assert!(err.to_string().contains("不能切换后端"));

    let ok = reject_mismatched_payload_backend(
        &json!({"threadId": "antigravity-1", "backend": "antigravity"}),
        "antigravity",
        "已创建的 Antigravity 会话不能切换后端",
        || async { panic!("matched backend must not probe existence") },
    )
    .await;
    assert!(ok.is_ok());

    let reloaded = probe_external_occupancy_and_reload("testStageMs", async { Ok(()) }, async {
        Ok("fresh-snapshot")
    })
    .await
    .unwrap();
    assert_eq!(reloaded, "fresh-snapshot");
}
