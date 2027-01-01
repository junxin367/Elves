use super::*;

#[tokio::test]
async fn quota_disk_reopens_after_native_claude_identity_without_waiting_for_get_usage() {
    let directory = tempfile::tempdir().unwrap();
    let cfg = WslConfig::default();
    let binding = crate::quota_snapshot::binding("claude", &cfg);
    let account =
        json!({"email":"user@example.test","organizationUuid":"A","opaque":"not-for-storage"});
    let first = Claude::open_for_test(directory.path()).unwrap();
    let scope = first.bind_quota_account(&cfg, &account, None);
    let at = now_ms() - 86_400_000 * 8;
    first.quota_snapshots.publish(&binding,&scope,&json!({"source":"claude-native-usage","observedAtMs":at,
        "fiveHour":{"usedPercentage":23,"resetsAt":null},"sevenDay":{"usedPercentage":8,"resetsAt":null}}),false);
    drop(first);
    let reopened = Claude::open_for_test(directory.path()).unwrap();
    let (tx, mut rx) = tokio::sync::oneshot::channel();
    reopened.bind_quota_account(&cfg, &account, Some(tx));
    let response = rx.try_recv().unwrap();
    assert_eq!(response["usage"]["historical"], true);
    assert_eq!(response["usage"]["observedAtMs"], at);
    assert_eq!(response["refreshing"], true);
    let (tx, mut rx) = tokio::sync::oneshot::channel();
    let new_scope = reopened.bind_quota_account(
        &cfg,
        &json!({"email":"user@example.test","organizationUuid":"B"}),
        Some(tx),
    );
    assert_ne!(scope, new_scope);
    assert!(rx.try_recv().is_err() && reopened.quota_snapshots.get(&binding, &new_scope).is_null());
}

#[test]
fn account_email_is_exported_without_private_account_fields() {
    let raw = json!({"rate_limits_available":true,"subscription_type":"max",
        "account":{"token":"must-not-export"},"session":{"total_cost_usd":123},
        "rate_limits":{"five_hour":{"utilization":0,"resets_at":"2026-11-13T01:00:00Z"},
            "seven_day":{"utilization":52.4,"resets_at":1794618000},
            "extra_usage":{"used_credits":99}}});
    let result = normalize_usage_with_account(&raw, 1234, Some("user@example.test"));
    assert_eq!(result["fiveHour"]["usedPercentage"], 0.0);
    assert_eq!(result["sevenDay"]["usedPercentage"], 52.4);
    assert_eq!(result["observedAtMs"], 1234);
    assert_eq!(result["subscriptionType"], "max");
    assert_eq!(result["accountEmail"], "user@example.test");
    assert!(!result.to_string().contains("must-not-export"));
    assert!(!result.to_string().contains("used_credits"));
    for changes in [
        json!({"rate_limits_available":false}),
        json!({"rate_limits":null}),
    ] {
        let mut invalid = raw.clone();
        for (key, value) in changes.as_object().unwrap() {
            invalid[key] = value.clone();
        }
        assert!(normalize_usage(&invalid, 1234).is_null());
    }
}

#[test]
fn invalid_account_email_is_not_exported() {
    let raw = json!({"rate_limits_available":true,
        "rate_limits":{"five_hour":{"used_percentage":24,"resets_at":1794618000}}});
    for email in [
        "",
        "user",
        "user@@example.test",
        "user\n@example.test",
        "<img src=x>@example.test",
        &"x".repeat(321),
    ] {
        let result = normalize_usage_with_account(&raw, 1234, Some(email));
        assert!(result.get("accountEmail").is_none());
        assert_eq!(result["fiveHour"]["usedPercentage"], 24.0);
    }
    assert!(
        normalize_usage(&raw, 1234).get("accountEmail").is_none(),
        "未提供邮箱时保持旧额度输出形状"
    );
}

#[test]
fn timezone_probe_prefers_login_environment_and_falls_back_to_localtime() {
    assert_eq!(
        time_zone_from_probe(
            "profile output\n__ELVES_TZ__America/Los_Angeles\n\
                 __ELVES_DATE__2026-11-14 21:33:37 PST -0800\n\
                 __ELVES_LOCALTIME__/usr/share/zoneinfo/Asia/Shanghai\n"
        ),
        Some("America/Los_Angeles".into())
    );
    assert_eq!(
        time_zone_from_probe(
            "__ELVES_TZ__\n\
                 __ELVES_DATE__2026-11-14 13:33:37 CST +0800\n\
                 __ELVES_LOCALTIME__/usr/share/zoneinfo/Asia/Shanghai\n"
        ),
        Some("Asia/Shanghai".into())
    );
    assert_eq!(
        time_zone_from_probe(
            "__ELVES_TZ__PST8PDT\n\
                 __ELVES_DATE__2026-11-14 21:33:37 PST -0800\n\
                 __ELVES_LOCALTIME__/usr/share/zoneinfo/Asia/Shanghai\n"
        ),
        None,
        "无法由浏览器 Intl 识别的 POSIX TZ 不能静默改用其他时区"
    );
}

#[test]
fn subscription_type_only_uses_native_field_and_missing_type_keeps_valid_usage() {
    let mut raw = json!({"rate_limits_available":true,
        "rate_limits":{"five_hour":{"used_percentage":24,"resets_at":1794618000}}});
    for kind in [
        Value::Null,
        json!(""),
        json!("   "),
        json!(false),
        json!(123),
        json!({"plan":"max"}),
        json!("<img src=x>"),
        json!("max\nprivate"),
        json!("x".repeat(65)),
    ] {
        raw["subscription_type"] = kind;
        let result = normalize_usage(&raw, 1234);
        assert!(result["subscriptionType"].is_null());
        assert_eq!(result["fiveHour"]["usedPercentage"], 24.0);
    }
    raw.as_object_mut().unwrap().remove("subscription_type");
    assert!(normalize_usage(&raw, 1234)["subscriptionType"].is_null());
    for kind in ["pro", "max", "team", "enterprise", "custom-plan", "max_5x"] {
        raw["subscription_type"] = json!(format!(" {kind} "));
        assert_eq!(normalize_usage(&raw, 1234)["subscriptionType"], kind);
    }
    raw["rate_limits_available"] = json!(false);
    assert!(
        normalize_usage(&raw, 1234).is_null(),
        "等级字段不能绕过 CLI 的额度可用性判断"
    );
}

#[test]
fn missing_and_invalid_windows_do_not_become_zero_percent() {
    let mut raw = json!({"rate_limits_available":true,"subscription_type":"pro",
        "rate_limits":{"five_hour":{"used_percentage":24,"resets_at":"secret-account-value"},
            "seven_day":{"utilization":101}}});
    let result = normalize_usage(&raw, 1234);
    assert_eq!(result["fiveHour"]["usedPercentage"], 24.0);
    assert!(result["fiveHour"]["resetsAt"].is_null());
    assert!(result.get("sevenDay").is_none());
    for invalid in [json!(-1), json!(true), json!("24"), Value::Null] {
        raw["rate_limits"]["five_hour"]["used_percentage"] = invalid;
        assert!(normalize_usage(&raw, 1234).is_null());
    }
}

#[tokio::test]
async fn native_control_uses_matching_read_only_requests_and_rejects_errors() {
    let (client, server) = tokio::io::duplex(4096);
    let (read, mut writer) = tokio::io::split(client);
    let mut reader = BufReader::new(read);
    let task = tokio::spawn(async move {
        let (read, mut writer) = tokio::io::split(server);
        let mut reader = BufReader::new(read);
        let mut line = String::new();
        reader.read_line(&mut line).await.unwrap();
        let request: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(request["type"], "control_request");
        assert_eq!(
            request["request"],
            json!({"subtype":"get_usage","skip_behaviors":true})
        );
        for frame in [
            json!({"type":"control_response","response":{"subtype":"success","request_id":"old","response":{"private":"discard"}}}),
            json!({"type":"control_response","response":{"subtype":"success","request_id":"usage","response":{"rate_limits_available":false}}}),
        ] {
            writer
                .write_all(format!("{frame}\n").as_bytes())
                .await
                .unwrap();
        }
    });
    let result = control(
        &mut reader,
        &mut writer,
        "usage",
        json!({"subtype":"get_usage","skip_behaviors":true}),
    )
    .await
    .unwrap();
    assert_eq!(result, json!({"rate_limits_available":false}));
    task.await.unwrap();
    let mut reader = BufReader::new(
        &b"{\"type\":\"control_response\",\"response\":{\"request_id\":\"usage\",\"subtype\":\"error\",\"error\":\"private-error\"}}\n"[..],
    );
    let failure = control(&mut reader, &mut tokio::io::sink(), "usage", json!({}))
        .await
        .unwrap_err();
    assert!(!failure.to_string().contains("private-error"));
}

#[tokio::test]
async fn cached_usage_stays_bound_to_instance_executable_and_freshness() {
    let directory = tempfile::tempdir().unwrap();
    let claude = Claude::open_for_test(directory.path()).unwrap();
    let config = WslConfig::default();
    let mut response = json!({"ok":true,"backend":"claude","instanceId":config.instance_id(),
        "usage":{"source":"claude-native-usage","observedAtMs":now_ms(),
            "fiveHour":{"usedPercentage":24,"resetsAt":null},"sevenDay":{"usedPercentage":0,"resetsAt":null}}});
    response["cacheStatus"] = json!({"state":"fresh","observedAtMs":response["usage"]["observedAtMs"],"refreshing":false,"error":null});
    claude.subscription_usage_cache.lock().await.insert(
        config.instance_id(),
        CachedUsage {
            config: config.clone(),
            checked: Instant::now(),
            retained: Some(response.clone()),
        },
    );
    let mut actual = claude
        .subscription_usage(config.clone(), false, false)
        .await
        .unwrap();
    assert!(
        actual["cacheStatus"]["retryAfterMs"]
            .as_u64()
            .is_some_and(|ms| ms > 0 && ms <= 60_000)
    );
    actual["cacheStatus"]
        .as_object_mut()
        .unwrap()
        .remove("retryAfterMs");
    assert_eq!(actual, response);
    for other in [
        WslConfig {
            user: "another-user".into(),
            ..config.clone()
        },
        WslConfig {
            distribution: "another-instance".into(),
            ..config.clone()
        },
        WslConfig {
            executable: "/other/claude".into(),
            ..config.clone()
        },
    ] {
        assert!(
            claude
                .subscription_usage(other, false, false)
                .await
                .unwrap()["usage"]
                .is_null()
        );
    }
    // 旧日期不清空最后一对真实窗口；界面按原采集时间显示“上次记录”。
    claude
        .subscription_usage_cache
        .lock()
        .await
        .get_mut(&config.instance_id())
        .unwrap()
        .retained
        .as_mut()
        .unwrap()["usage"]["observedAtMs"] = json!(now_ms() - USAGE_RETENTION_MS);
    assert_eq!(
        claude
            .subscription_usage(config, false, false)
            .await
            .unwrap()["usage"]["fiveHour"]["usedPercentage"],
        24
    );
}

#[test]
fn usage_cache_refreshes_after_a_minute_and_keeps_retained_result_for_display() {
    let config = WslConfig::default();
    let response = |observed: u64| {
        json!({"ok":true,"backend":"claude","instanceId":config.instance_id(),
            "usage":{"source":"claude-native-usage","observedAtMs":observed,
                "fiveHour":{"usedPercentage":24,"resetsAt":null},"sevenDay":{"usedPercentage":0,"resetsAt":null}}})
    };
    let empty =
        json!({"ok":true,"backend":"claude","instanceId":config.instance_id(),"usage":null});
    let entry = |age: Duration, retained: Option<Value>| CachedUsage {
        config: config.clone(),
        checked: Instant::now() - age,
        retained,
    };
    let stale = USAGE_REFRESH + Duration::from_secs(1);
    let fresh = response(now_ms());
    let recent = entry(Duration::ZERO, Some(fresh.clone()));
    assert_eq!(
        cached_usage(Some(&recent), &config, true, false),
        (Some(fresh.clone()), false),
        "一分钟内直接复用，不启动 CLI"
    );
    assert_eq!(
        cached_usage(Some(&recent), &config, true, true),
        (Some(fresh), false),
        "健康缓存不受手动点击影响"
    );
    let older = response(now_ms() - 30 * 60 * 1000);
    let expired = entry(stale, Some(older.clone()));
    let mut refreshing = older.clone();
    refreshing["refreshing"] = json!(true);
    assert_eq!(
        cached_usage(Some(&expired), &config, true, false),
        (Some(refreshing), true),
        "超过一分钟先返回保留结果供立即显示，并在后台刷新"
    );
    assert_eq!(
        cached_usage(Some(&expired), &config, false, false),
        (Some(older.clone()), false),
        "只读设备只看保留结果，不触发刷新"
    );
    assert_eq!(
        cached_usage(
            Some(&entry(Duration::ZERO, Some(older.clone()))),
            &config,
            true,
            false
        ),
        (Some(older), false),
        "刷新失败后的退避期内保留原结果和原采集时间"
    );
    assert_eq!(
        cached_usage(Some(&entry(Duration::ZERO, None)), &config, true, false),
        (Some(empty.clone()), false),
        "失败退避期内不重复启动 CLI"
    );
    assert_eq!(
        cached_usage(Some(&entry(stale, None)), &config, true, false),
        (None, false),
        "没有可显示结果时等待本次读取"
    );
    let outdated = entry(stale, Some(response(now_ms() - USAGE_RETENTION_MS)));
    let (saved, refresh) = cached_usage(Some(&outdated), &config, true, false);
    assert!(
        refresh && saved.unwrap()["usage"]["sevenDay"].is_object(),
        "长期保留不推迟正常刷新"
    );
    assert_eq!(
        cached_usage(Some(&outdated), &config, false, false),
        (outdated.retained.clone(), false)
    );
    let other = WslConfig {
        user: "another-user".into(),
        ..config.clone()
    };
    assert_eq!(
        cached_usage(Some(&recent), &other, true, false),
        (None, false),
        "其他实例或用户不能复用"
    );
    assert_eq!(
        cached_usage(None, &config, false, false),
        (Some(empty), false)
    );
    let mut transient_failed = response(now_ms() - 30 * 60 * 1000);
    transient_failed["queryError"] = crate::cache::failure("query_failed", "timeout");
    let failed_within = entry(Duration::from_secs(3), Some(transient_failed.clone()));
    assert_eq!(
        cached_usage(Some(&failed_within), &config, true, false).1,
        false,
        "瞬时失败 3 秒内处于 15 秒短退避期"
    );
    assert_eq!(
        cached_usage(Some(&failed_within), &config, true, true).1,
        false,
        "瞬时失败 5 秒最小防抖内手动展开也不重复启动 CLI"
    );
    let failed_manual_ready = entry(Duration::from_secs(6), Some(transient_failed.clone()));
    assert_eq!(
        cached_usage(Some(&failed_manual_ready), &config, true, false).1,
        false,
        "瞬时失败 6 秒时仍在 15 秒自动退避内"
    );
    assert_eq!(
        cached_usage(Some(&failed_manual_ready), &config, true, true).1,
        true,
        "瞬时失败超过 5 秒后手动展开应允许立即重试"
    );
    assert!(
        crate::cache::retry_after_ms(
            failed_manual_ready.checked,
            claude_cache_cooldown(&failed_manual_ready, false),
        )
        .is_some_and(|ms| ms > 0 && ms <= 10_000)
    );
    let failed_ready = entry(
        FAILURE_RETRY + Duration::from_secs(1),
        Some(transient_failed),
    );
    assert_eq!(
        cached_usage(Some(&failed_ready), &config, true, false).1,
        true,
        "瞬时失败超过 15 秒后应尽快在后台重试"
    );

    let mut incomplete_failed = response(now_ms() - 30 * 60 * 1000);
    incomplete_failed["queryError"] = crate::cache::failure("incomplete", "partial");
    let incomplete_within = entry(Duration::from_secs(6), Some(incomplete_failed.clone()));
    assert_eq!(
        cached_usage(Some(&incomplete_within), &config, true, false).1,
        false,
        "incomplete 6 秒时处于 15 秒自动退避期"
    );
    assert_eq!(
        cached_usage(Some(&incomplete_within), &config, true, true).1,
        true,
        "incomplete 超过 5 秒后手动展开允许立即重试"
    );
    let incomplete_ready = entry(
        FAILURE_RETRY + Duration::from_secs(1),
        Some(incomplete_failed),
    );
    assert_eq!(
        cached_usage(Some(&incomplete_ready), &config, true, false).1,
        true,
        "incomplete 超过 15 秒后应与 AGY 对齐自动重试"
    );

    let mut unsupported_failed = response(now_ms() - 30 * 60 * 1000);
    unsupported_failed["queryError"] = crate::cache::failure("unsupported", "api-key");
    let unsupported_mid = entry(Duration::from_secs(20), Some(unsupported_failed));
    assert_eq!(
        cached_usage(Some(&unsupported_mid), &config, true, false).1,
        false,
        "unsupported 应维持 60 秒自动退避"
    );
    assert_eq!(
        cached_usage(Some(&unsupported_mid), &config, true, true).1,
        true,
        "unsupported 超过 5 秒后手动展开允许复核"
    );

    // 无 accountScope 的失败响应在退避期内仍保留 queryError 且不凭空注入 accountScope: null。
    let no_scope_failed = json!({
        "ok": true,
        "backend": "claude",
        "instanceId": config.instance_id(),
        "usage": null,
        "invalidate": false,
        "queryError": crate::cache::failure("query_failed", "wsl timeout")
    });
    let no_scope_entry = entry(Duration::from_secs(3), Some(no_scope_failed.clone()));
    let (cached_no_scope, should_refresh) =
        cached_usage(Some(&no_scope_entry), &config, true, false);
    assert!(!should_refresh);
    let cached_no_scope = cached_no_scope.unwrap();
    assert_eq!(cached_no_scope["queryError"]["kind"], "query_failed");
    assert!(cached_no_scope.get("accountScope").is_none());

    let now = now_ms();
    let expired_resp = json!({
        "ok": true,
        "backend": "claude",
        "instanceId": config.instance_id(),
        "usage": {
            "source": "claude-native-usage",
            "observedAtMs": now - 60_000,
            "fiveHour": {"usedPercentage": 100.0, "resetsAt": now - 2_000},
            "sevenDay": {"usedPercentage": 20.0, "resetsAt": now + 86_400_000}
        }
    });
    let crossed = entry(Duration::from_secs(20), Some(expired_resp.clone()));
    assert!(
        cached_usage(Some(&crossed), &config, true, false).1,
        "Claude 5h 窗口在上次查询后刚跨过重置时间，须立即触发后台强制刷新"
    );
    let still_expired_short = entry(Duration::from_secs(1), Some(expired_resp.clone()));
    assert!(
        !cached_usage(Some(&still_expired_short), &config, true, false).1,
        "上次查询时窗口已过期且距今仅 1s，应处于 15s 短重试冷却内"
    );
    let still_expired_ready = entry(Duration::from_secs(16), Some(expired_resp.clone()));
    assert!(
        cached_usage(Some(&still_expired_ready), &config, true, false).1,
        "Claude 持续过期超过 15s 后须自动重拉而非干等 60s"
    );
    let mut unauth_expired = expired_resp;
    unauth_expired["queryError"] = crate::cache::failure("unauthenticated", "401");
    let unauth_expired_entry = entry(Duration::from_secs(20), Some(unauth_expired));
    assert!(
        !cached_usage(Some(&unauth_expired_entry), &config, true, false).1,
        "未登录态即使旧快照已过期，仍保持 60s 自动退避"
    );
}

// 价格表精简、磁盘缓存与失败退避的用例随实现移到 public_prices.rs。

#[tokio::test]
async fn local_details_reuse_cache_without_scanning_and_stay_bound_to_instance_and_window() {
    let directory = tempfile::tempdir().unwrap();
    let claude = Claude::open_for_test(directory.path()).unwrap();
    let config = WslConfig::default();
    let mut response = json!({"ok":true,"backend":"claude","instanceId":config.instance_id(),
        "usage":{"source":"claude-native-usage","observedAtMs":now_ms(),
            "fiveHour":{"usedPercentage":24,"resetsAt":now_ms()+9000000}}});
    response["cacheStatus"] = json!({"state":"fresh","observedAtMs":response["usage"]["observedAtMs"],"refreshing":false,"error":null});
    claude.subscription_usage_cache.lock().await.insert(
        config.instance_id(),
        CachedUsage {
            config: config.clone(),
            checked: Instant::now(),
            retained: Some(response.clone()),
        },
    );
    let mut first_read = claude
        .subscription_usage(config.clone(), false, false)
        .await
        .unwrap();
    assert!(
        first_read["cacheStatus"]["retryAfterMs"]
            .as_u64()
            .is_some_and(|ms| ms > 0 && ms <= 60_000)
    );
    first_read["cacheStatus"]
        .as_object_mut()
        .unwrap()
        .remove("retryAfterMs");
    assert_eq!(first_read, response, "没有详情缓存时普通读取不能启动扫描");
    let metrics = json!({"fiveHour":{"source":"claude-wsl-local-journal","usedTokens":110,"usedCostUsd":null}});
    claude.local_usage_cache.lock().await.insert(
        config.instance_id(),
        CachedLocalUsage {
            config: config.clone(),
            checked: Instant::now(),
            windows: local_windows(&response["usage"]),
            retained: Some((now_ms(), metrics.clone())),
        },
    );
    let mut cached = claude
        .subscription_usage(config.clone(), false, false)
        .await
        .unwrap();
    assert_eq!(cached["usage"]["fiveHour"]["metrics"], metrics["fiveHour"]);
    let mut detailed = claude
        .subscription_usage(config.clone(), false, true)
        .await
        .unwrap();
    assert_eq!(
        detailed["usage"]["fiveHour"]["metrics"],
        metrics["fiveHour"]
    );
    cached["cacheStatus"]
        .as_object_mut()
        .unwrap()
        .remove("retryAfterMs");
    detailed["cacheStatus"]
        .as_object_mut()
        .unwrap()
        .remove("retryAfterMs");
    assert_eq!(cached, detailed, "普通读取可直接复用展开时的同一份详情");
    let mut changed = response["usage"].clone();
    changed["fiveHour"]["resetsAt"] = json!(now_ms() + 18000000);
    assert!(
        claude
            .local_usage(&config, &changed, false, false)
            .await
            .is_null()
    );
    let other = WslConfig {
        user: "other-user".into(),
        ..config.clone()
    };
    assert!(
        claude
            .local_usage(&other, &response["usage"], false, false)
            .await
            .is_null()
    );
    assert!(
        !crate::public_prices::requested(directory.path()),
        "普通额度读取不下载价格、不扫描日志"
    );
    claude
        .local_usage_cache
        .lock()
        .await
        .get_mut(&config.instance_id())
        .unwrap()
        .retained = Some((now_ms() - USAGE_RETENTION_MS, metrics.clone()));
    assert!(
        claude
            .subscription_usage(config.clone(), false, false)
            .await
            .unwrap()["usage"]["fiveHour"]["metrics"]
            .is_null(),
        "普通读取不返回已过期的详情缓存"
    );
}

#[tokio::test]
async fn local_details_negative_cache_keeps_retry_backoff_without_loading_prices() {
    let directory = tempfile::tempdir().unwrap();
    let claude = Claude::open_for_test(directory.path()).unwrap();
    let config = WslConfig::default();
    let usage = json!({"fiveHour":{"usedPercentage":24,"resetsAt":now_ms()+9000000}});
    claude.local_usage_cache.lock().await.insert(
        config.instance_id(),
        CachedLocalUsage {
            config: config.clone(),
            checked: Instant::now(),
            windows: local_windows(&usage),
            retained: None,
        },
    );
    assert!(
        claude
            .local_usage(&config, &usage, true, false)
            .await
            .is_null(),
        "已缓存的失败与从未读取必须区分，一分钟内不反复扫描"
    );
    assert!(!crate::public_prices::requested(directory.path()));
    assert!(
        claude.cached_local_usage(&config, &usage).await.is_none(),
        "失败不产生可随普通读取附带的详情"
    );
    let metrics = json!({"fiveHour":{"source":"claude-wsl-local-journal","usedTokens":110}});
    claude
        .local_usage_cache
        .lock()
        .await
        .get_mut(&config.instance_id())
        .unwrap()
        .retained = Some((now_ms() - 600_000, metrics.clone()));
    assert_eq!(
        claude.local_usage(&config, &usage, true, false).await,
        metrics,
        "失败退避期间仍返回同窗口保留的统计，且不重新扫描"
    );
    assert!(!crate::public_prices::requested(directory.path()));
    let changed = WslConfig {
        executable: "/other/claude".into(),
        ..config
    };
    assert!(claude.cached_local_usage(&changed, &usage).await.is_none());
}

#[tokio::test]
async fn claude_account_profile_persists_multi_account_and_api_switch_across_restarts() {
    let directory = tempfile::tempdir().unwrap();
    let config = WslConfig::default();
    let binding = crate::quota_snapshot::binding("claude", &config);

    // 1. 正式表 account_profiles 与 quota_observations 持久保存，超过 72 小时重启后直接恢复邮箱、版本与冷启动额度。
    let first = Claude::open_for_test(directory.path()).unwrap();
    let account = json!({"email":"sarah@example.test","organizationUuid":"org-1"});
    let scope = first.bind_quota_account(&config, &account, None);
    let old_at = now_ms() - 8 * 24 * 60 * 60 * 1000;
    first
        .save_account_profile(
            &config,
            Some(&scope),
            Some("sarah@example.test".to_owned()),
            Some("pro".to_owned()),
            false,
        )
        .await;
    // 将观测时间回拨到 8 天前，验证超过 72 小时也不自动清空。
    let mut stored_old =
        crate::account_profile::read_active_account(directory.path(), &config.instance_id())
            .unwrap()
            .unwrap();
    stored_old.observed_at = old_at;
    stored_old.rpc_verified_at = old_at;
    crate::account_profile::upsert_active_account(directory.path(), stored_old).unwrap();
    first.quota_snapshots.publish(
        &binding,
        &scope,
        &json!({
            "source": "claude-native-usage",
            "observedAtMs": old_at,
            "accountEmail": "sarah@example.test",
            "subscriptionType": "pro",
            "fiveHour": {"usedPercentage": 32.0, "resetsAt": null},
            "sevenDay": {"usedPercentage": 15.0, "resetsAt": null}
        }),
        false,
    );
    drop(first);

    let reopened = Claude::open_for_test(directory.path()).unwrap();
    assert_eq!(
        reopened.cached_account_profile(&config).await,
        (
            Some("sarah@example.test".to_owned()),
            Some("Pro".to_owned())
        ),
        "重启后未开会话也应从持久化记录立即回显账号与版本（超过 72 小时也不清空）"
    );
    let db_record =
        crate::account_profile::read_active_account(directory.path(), &config.instance_id())
            .unwrap()
            .expect("迁移后应统一写入 harness.db 的正式表 account_profiles");
    assert_eq!(db_record.backend, "claude");
    assert_eq!(db_record.email.as_deref(), Some("sarah@example.test"));
    assert_eq!(db_record.subscription_type.as_deref(), Some("pro"));
    assert!(
        !directory
            .path()
            .join(format!(
                "claude-account-{}.json",
                elves_core::sha256_hex(&config.instance_id())
            ))
            .exists(),
        "统一存入 SQLite 后不得再写入散落 claude-account-*.json 文件"
    );
    assert_eq!(
        reopened.account_profile_for_settings(&config, false).await,
        (
            Some("sarah@example.test".to_owned()),
            Some("Pro".to_owned())
        )
    );
    let cold_usage = reopened
        .subscription_usage(config.clone(), false, false)
        .await
        .unwrap();
    assert_eq!(cold_usage["usage"]["accountEmail"], "sarah@example.test");
    assert_eq!(cold_usage["usage"]["subscriptionType"], "pro");
    assert_eq!(cold_usage["usage"]["fiveHour"]["usedPercentage"], 32.0);

    // 2. 会话/目录 initialize 触发更新：同账号保留已有版本；换号后保留旧账号档案为 inactive 且不把旧版本串给新账号；
    //    切回原账号时自动恢复原账号留存的版本标签。
    reopened
        .observe_native_account_init(&config, &json!({"account": account}))
        .await;
    assert_eq!(
        reopened.cached_account_profile(&config).await,
        (
            Some("sarah@example.test".to_owned()),
            Some("Pro".to_owned())
        ),
        "同账号 initialize 更新不应误清已有版本标签"
    );
    let switched_account = json!({"email":"other@example.test","organizationUuid":"org-2"});
    reopened
        .observe_native_account_init(&config, &json!({"account": switched_account}))
        .await;
    assert_eq!(
        reopened.cached_account_profile(&config).await,
        (Some("other@example.test".to_owned()), None),
        "换号后新账号不得继承上一账号的旧版本标签"
    );
    let all_accounts =
        crate::account_profile::list_account_profiles(directory.path(), &config.instance_id())
            .unwrap();
    assert_eq!(all_accounts.len(), 2, "同实例多账号档案应共存而不互相覆盖");
    assert!(all_accounts.iter().any(|a| {
        a.email.as_deref() == Some("sarah@example.test")
            && a.status == "inactive"
            && a.subscription_type.as_deref() == Some("pro")
    }));
    // 切回原账号 sarah：自动恢复其历史保留的版本标签 Pro 与历史额度。
    reopened
        .observe_native_account_init(&config, &json!({"account": account}))
        .await;
    assert_eq!(
        reopened.cached_account_profile(&config).await,
        (
            Some("sarah@example.test".to_owned()),
            Some("Pro".to_owned())
        ),
        "切回已存档账号应自动恢复其保留的版本标签"
    );

    // 3. 切换至 API 模式（deactivate_for_api_mode）：API 模式下不回显旧账号，但 SQLite 保留账号档案与历史额度；
    //    切回账号模式进入设置页时自动重新激活并秒级恢复原账号。
    reopened
        .deactivate_for_api_mode(&config.instance_id(), Some(&config))
        .await;
    assert_eq!(reopened.cached_account_profile(&config).await, (None, None));
    assert!(
        crate::account_profile::read_active_account(directory.path(), &config.instance_id())
            .unwrap()
            .is_none()
    );
    assert!(
        reopened
            .quota_snapshots
            .persisted_record_for_scope(&binding, &scope)
            .is_some(),
        "切去 API 模式应保留原账号历史完整额度快照供切回时恢复"
    );
    assert_eq!(
        reopened.account_profile_for_settings(&config, false).await,
        (
            Some("sarah@example.test".to_owned()),
            Some("Pro".to_owned())
        ),
        "从 API 模式切回账号模式时应自动重新激活并恢复原账号与版本"
    );

    // 4. 显式退出当前活跃账号：仅当前账号清空并标 signed_out，同实例其他历史账号档案仍保留。
    reopened
        .save_account_profile(&config, None, None, None, true)
        .await;
    drop(reopened);
    let after_logout = Claude::open_for_test(directory.path()).unwrap();
    assert_eq!(
        after_logout.cached_account_profile(&config).await,
        (None, None)
    );
    let remaining =
        crate::account_profile::list_account_profiles(directory.path(), &config.instance_id())
            .unwrap();
    assert!(
        remaining
            .iter()
            .any(|a| a.status == "signed_out" && a.email.is_none())
    );
    assert!(
        remaining.iter().any(|a| {
            a.email.as_deref() == Some("other@example.test") && a.status == "inactive"
        })
    );
}

#[tokio::test]
async fn cold_restart_failed_refresh_rebinds_persisted_profile_and_omits_null_scope_when_unknown() {
    let directory = tempfile::tempdir().unwrap();
    let config = WslConfig::default();
    let binding = crate::quota_snapshot::binding("claude", &config);

    // 1. 预置重启前持久化的账号档案与完整 5h/7d 快照。
    let first = Claude::open_for_test(directory.path()).unwrap();
    let account = json!({"email":"persist@example.test","organizationUuid":"org-p"});
    let scope = first.bind_quota_account(&config, &account, None);
    first
        .save_account_profile(
            &config,
            Some(&scope),
            Some("persist@example.test".to_owned()),
            Some("max".to_owned()),
            false,
        )
        .await;
    let observed_at = now_ms() - 120_000;
    let five_end = now_ms() + 10_000_000;
    let seven_end = now_ms() + 500_000_000;
    first.quota_snapshots.publish(
        &binding,
        &scope,
        &json!({
            "source": "claude-native-usage",
            "observedAtMs": observed_at,
            "accountEmail": "persist@example.test",
            "subscriptionType": "max",
            "fiveHour": {"usedPercentage": 35.0, "resetsAt": five_end},
            "sevenDay": {"usedPercentage": 12.0, "resetsAt": seven_end}
        }),
        false,
    );
    drop(first);

    // 2. 重启后内存缓存为空，首次后台刷新在拿到 initialize 前即失败（scope=None, query_failed）：
    //    必须回退查询持久化 profile 并绑定原快照，保留原 accountScope 与完整 usage。
    let reopened = Claude::open_for_test(directory.path()).unwrap();
    let failed = reopened
        .finalize_account_usage(
            &config,
            None,
            Value::Null,
            false,
            crate::cache::failure("query_failed", "wsl timeout"),
            false,
            None,
            None,
        )
        .await;
    assert_eq!(failed["accountScope"].as_str(), Some(scope.as_str()));
    assert_eq!(failed["usage"]["fiveHour"]["usedPercentage"], 35.0);
    assert_eq!(failed["usage"]["sevenDay"]["usedPercentage"], 12.0);
    assert_eq!(failed["usage"]["historical"], true);
    assert_eq!(failed["invalidate"], false);
    assert_eq!(failed["queryError"]["kind"], "query_failed");

    // 3. 无持久化账号档案的全新实例首次查询失败时：响应不得写入 "accountScope": null。
    let fresh_dir = tempfile::tempdir().unwrap();
    let fresh = Claude::open_for_test(fresh_dir.path()).unwrap();
    let unknown_failed = fresh
        .finalize_account_usage(
            &config,
            None,
            Value::Null,
            false,
            crate::cache::failure("query_failed", "cli start failed"),
            false,
            None,
            None,
        )
        .await;
    assert!(
        unknown_failed.get("accountScope").is_none(),
        "无法确定 scope 且为 query_failed 时不得写入 accountScope: null: {unknown_failed}"
    );
    assert!(unknown_failed["usage"].is_null());
    assert_eq!(unknown_failed["invalidate"], false);

    // 4. 明确 unavailable（unsupported）时仍保留显式 accountScope: null 与 invalidate: true。
    let unavailable_resp = fresh
        .finalize_account_usage(
            &config,
            None,
            Value::Null,
            true,
            crate::cache::failure("unsupported", "unsupported"),
            true,
            None,
            None,
        )
        .await;
    assert!(
        unavailable_resp
            .get("accountScope")
            .is_some_and(Value::is_null)
    );
    assert_eq!(unavailable_resp["invalidate"], true);
}

#[tokio::test]
async fn active_local_windows_keeps_seven_day_when_five_hour_expired() {
    let now = now_ms();
    let usage = json!({
        "source": "claude-native-usage",
        "observedAtMs": now - 6 * 3600 * 1000,
        "historical": true,
        "fiveHour": {"usedPercentage": 80.0, "resetsAt": now - 60_000},
        "sevenDay": {"usedPercentage": 25.0, "resetsAt": now + 3 * 86_400_000}
    });
    assert!(crate::quota_snapshot::expired(&usage, now));
    assert!(crate::quota_snapshot::has_active_window(&usage, now));
    let active = active_local_windows(&usage, now);
    let items = active.as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["key"], "sevenDay");
}

#[tokio::test]
async fn auto_recheck_reports_refreshing_and_omits_retry_after_while_background_refresh_inflight() {
    let directory = tempfile::tempdir().unwrap();
    let claude = Claude::open_for_test(directory.path()).unwrap();
    let config = WslConfig::default();
    let instance = config.instance_id();
    let account = json!({"email": "inflight@example.test", "organizationUuid": "org-i"});
    let scope = claude.bind_quota_account(&config, &account, None);
    let binding = crate::quota_snapshot::binding("claude", &config);
    let snapshot = json!({
        "source": "claude-native-usage",
        "observedAtMs": now_ms() - 120_000,
        "accountEmail": "inflight@example.test",
        "subscriptionType": "pro",
        "fiveHour": {"usedPercentage": 40.0, "resetsAt": now_ms() + 10_000_000},
        "sevenDay": {"usedPercentage": 20.0, "resetsAt": now_ms() + 500_000_000}
    });
    claude
        .quota_snapshots
        .publish(&binding, &scope, &snapshot, false);

    // 模拟 6 秒前发生过 query_failed（仍在 15 秒自动退避期内），随后手动短重试触发后台刷新且锁仍在途。
    claude.subscription_usage_cache.lock().await.insert(
        instance.clone(),
        CachedUsage {
            config: config.clone(),
            checked: Instant::now() - Duration::from_secs(6),
            retained: Some(json!({
                "ok": true,
                "backend": "claude",
                "instanceId": &instance,
                "accountScope": &scope,
                "usage": snapshot,
                "invalidate": false,
                "queryError": crate::cache::failure("query_failed", "wsl timeout"),
            })),
        },
    );
    let lock =
        crate::keyed_locks::keyed_lock(&claude.locks, &format!("subscription-usage:{instance}"))
            .await;
    let inflight_guard = lock.lock().await;

    let recheck = claude
        .subscription_usage_with_mode(config.clone(), true, false, false)
        .await
        .unwrap();
    assert_eq!(recheck["refreshing"], true);
    assert_eq!(recheck["cacheStatus"]["refreshing"], true);
    assert!(
        recheck["cacheStatus"].get("retryAfterMs").is_none(),
        "后台刷新仍在途时自动复查应省略 retryAfterMs: {recheck}"
    );

    // 后台刷新释放锁后（仍在 15 秒退避期内），自动复查恢复 refreshing: false 并返回剩余 retryAfterMs。
    drop(inflight_guard);
    let idle = claude
        .subscription_usage_with_mode(config.clone(), true, false, false)
        .await
        .unwrap();
    assert_ne!(idle["refreshing"], true);
    assert_eq!(idle["cacheStatus"]["refreshing"], false);
    assert!(
        idle["cacheStatus"]["retryAfterMs"]
            .as_u64()
            .is_some_and(|ms| ms > 0 && ms <= 15_000)
    );
}

#[tokio::test]
async fn consecutive_cold_restart_failures_keep_profile_email_and_tier_and_ignore_empty_scope() {
    let directory = tempfile::tempdir().unwrap();
    let config = WslConfig::default();
    let binding = crate::quota_snapshot::binding("claude", &config);

    // 预置持久化账号档案（含邮箱与等级）以及磁盘完整 5h/7d 快照（刻意不含 accountEmail/subscriptionType）。
    let first = Claude::open_for_test(directory.path()).unwrap();
    let account = json!({"email": "persist2@example.test", "organizationUuid": "org-p2"});
    let scope = first.bind_quota_account(&config, &account, None);
    first
        .save_account_profile(
            &config,
            Some(&scope),
            Some("persist2@example.test".to_owned()),
            Some("max".to_owned()),
            false,
        )
        .await;
    let observed_at = now_ms() - 120_000;
    first.quota_snapshots.publish(
        &binding,
        &scope,
        &json!({
            "source": "claude-native-usage",
            "observedAtMs": observed_at,
            "fiveHour": {"usedPercentage": 35.0, "resetsAt": now_ms() + 10_000_000},
            "sevenDay": {"usedPercentage": 12.0, "resetsAt": now_ms() + 500_000_000}
        }),
        false,
    );
    drop(first);

    // 冷重启后连续两次 query_failed：两次都必须从持久化/内存账号档案补齐 accountEmail 与 subscriptionType。
    let reopened = Claude::open_for_test(directory.path()).unwrap();
    for attempt in 1..=2 {
        let failed = reopened
            .finalize_account_usage(
                &config,
                None,
                Value::Null,
                false,
                crate::cache::failure("query_failed", "wsl timeout"),
                false,
                None,
                None,
            )
            .await;
        assert_eq!(
            failed["accountScope"].as_str(),
            Some(scope.as_str()),
            "第 {attempt} 次失败应保留持久化 scope"
        );
        assert_eq!(
            failed["usage"]["accountEmail"], "persist2@example.test",
            "第 {attempt} 次失败应补齐 accountEmail"
        );
        assert_eq!(
            failed["usage"]["subscriptionType"], "max",
            "第 {attempt} 次失败应补齐 subscriptionType"
        );
    }

    // 若内存缓存意外存有空字符串 accountScope，必须过滤掉并回退至持久化 profile 而非继续传播 ""。
    reopened.subscription_usage_cache.lock().await.insert(
        config.instance_id(),
        CachedUsage {
            config: config.clone(),
            checked: Instant::now(),
            retained: Some(json!({
                "ok": true,
                "backend": "claude",
                "instanceId": config.instance_id(),
                "accountScope": "",
                "usage": null,
                "invalidate": false,
            })),
        },
    );
    let recovered = reopened
        .finalize_account_usage(
            &config,
            None,
            Value::Null,
            false,
            crate::cache::failure("query_failed", "wsl timeout"),
            false,
            None,
            None,
        )
        .await;
    assert_eq!(recovered["accountScope"].as_str(), Some(scope.as_str()));
    assert_eq!(recovered["usage"]["accountEmail"], "persist2@example.test");
    assert_eq!(recovered["usage"]["subscriptionType"], "max");
}

#[test]
fn parse_local_metrics_stdout_skips_profile_noise_via_sentinel() {
    let noisy = "Welcome to Ubuntu 24.04\nproxy enabled\n__ELVES_CLAUDE_USAGE_STATS__{\"fiveHour\":{\"usedTokens\":420,\"usedCostUsd\":0.12}}\n";
    let parsed =
        parse_local_metrics_stdout(noisy.as_bytes()).expect("哨兵后的 JSON 应能穿透登录横幅解析");
    assert_eq!(parsed["fiveHour"]["usedTokens"], 420);
    assert_eq!(parsed["fiveHour"]["usedCostUsd"], 0.12);

    // 无哨兵但为纯 JSON 对象时仍兼容旧输出格式。
    let legacy = "{\"sevenDay\":{\"usedTokens\":100}}\n";
    let legacy_parsed = parse_local_metrics_stdout(legacy.as_bytes()).unwrap();
    assert_eq!(legacy_parsed["sevenDay"]["usedTokens"], 100);

    // 损坏输出返回 Err，不得伪造 0。
    assert!(parse_local_metrics_stdout(b"banner only\nnot json\n").is_err());
    assert!(parse_local_metrics_stdout(b"__ELVES_CLAUDE_USAGE_STATS__[1,2,3]\n").is_err());
}

/// 用户要求（CLAUDE-001）：额度缺失的两种“成功返回”要能在诊断日志里区分，且日志不含账号、比例和重置时间。
#[test]
fn quota_state_diagnostic_distinguishes_unsupported_from_incomplete_without_sensitive_values() {
    // 1) CLI 明确不提供额度（API Key / 第三方中转等认证方式）。
    let unsupported = quota_state_diagnostic(
        &json!({"rate_limits_available":false,"subscription_type":null,"rate_limits":null}),
        false,
        false,
    );
    assert_eq!(unsupported["rateLimitsAvailable"], false);
    assert_eq!(unsupported["rateLimits"], "null");
    assert!(unsupported["subscriptionType"].is_null());
    // 2) 有订阅、声明可用，但窗口为空——截图里“有订阅却没有额度”的形状，必须能与上一种区分。
    let empty = quota_state_diagnostic(
        &json!({"rate_limits_available":true,"subscription_type":"pro","rate_limits":null}),
        true,
        false,
    );
    assert_eq!(empty["rateLimitsAvailable"], true);
    assert_eq!(empty["subscriptionType"], "pro");
    assert_eq!(empty["rateLimits"], "null");
    assert_eq!(empty["hasFiveHour"], false);
    assert_eq!(empty["hasSevenDay"], false);
    // 3) 只有一个窗口：记录缺的是哪个。
    let one = quota_state_diagnostic(
        &json!({"rate_limits_available":true,"subscription_type":"max",
            "rate_limits":{"five_hour":{"utilization":37,"resets_at":"2026-12-06T14:00:00+00:00"},"seven_day":null}}),
        true,
        true,
    );
    assert_eq!(one["rateLimits"], "object");
    assert_eq!(one["hasFiveHour"], true);
    assert_eq!(one["hasSevenDay"], false);
    assert_eq!(one["local"], true);
    // 4) 不泄露：不含比例、重置时间、邮箱。
    let text = one.to_string();
    assert!(
        !text.contains("37") && !text.contains("2026-12-06") && !text.contains('@'),
        "{text}"
    );
}

#[tokio::test]
async fn opt046_1c3_stopped_wsl_and_five_min_idle_pause_background_quota_probe() {
    // 场景 A：Stopped WSL 后台自动轮询零唤醒，直接返回持久化快照且 refreshing != true。
    let dir_stopped = tempfile::tempdir().unwrap();
    let claude_stopped = Claude::open_for_test(dir_stopped.path()).unwrap();
    let stopped_distro = "opt046-1c3-claude-stopped";
    let _stopped_guard =
        crate::wsl_gateway::wake_policy::override_wsl_running_for_test(stopped_distro, false);
    let stopped_cfg = WslConfig {
        distribution: stopped_distro.into(),
        user: "elves-test".into(),
        executable: "/home/elves-test/.local/bin/claude".into(),
    };
    let account = json!({"email": "stopped@example.test", "organizationUuid": "org-stop"});
    let scope = claude_stopped.bind_quota_account(&stopped_cfg, &account, None);
    let binding = crate::quota_snapshot::binding("claude", &stopped_cfg);
    let future_reset = now_ms() + 3_600_000;
    let persisted_snap = json!({
        "source": "claude-native-usage",
        "observedAtMs": now_ms() - 120_000,
        "accountEmail": "stopped@example.test",
        "subscriptionType": "pro",
        "fiveHour": {"usedPercentage": 18.0, "resetsAt": future_reset},
        "sevenDay": {"usedPercentage": 9.0, "resetsAt": future_reset + 86_400_000},
    });
    claude_stopped
        .quota_snapshots
        .publish(&binding, &scope, &persisted_snap, false);
    claude_stopped
        .save_account_profile(
            &stopped_cfg,
            Some(&scope),
            Some("stopped@example.test".into()),
            Some("pro".into()),
            false,
        )
        .await;

    let before = crate::wsl_gateway::metrics_snapshot();
    let stopped_res = claude_stopped
        .subscription_usage_with_mode(stopped_cfg.clone(), true, false, false)
        .await
        .unwrap();
    let after = crate::wsl_gateway::metrics_snapshot();
    assert_eq!(stopped_res["usage"]["fiveHour"]["usedPercentage"], 18.0);
    assert_ne!(
        stopped_res["refreshing"], true,
        "决策 1A：Stopped WSL 自动轮询必须返回持久化快照且不得标 refreshing=true 唤醒 CLI: {stopped_res}"
    );
    assert!(
        after.blocked_stopped_count > before.blocked_stopped_count,
        "Stopped WSL 拦截必须递增 blocked_stopped_count"
    );

    // 场景 B：Running WSL 连续空闲 >= 5 分钟且未跨过 resetsAt 时暂停后台自动轮询；
    // 跨过 resetsAt 或手动刷新时立即恢复。
    let dir_idle = tempfile::tempdir().unwrap();
    let claude_idle = Claude::open_for_test(dir_idle.path()).unwrap();
    let idle_distro = "opt046-1c3-claude-idle";
    let _running_guard =
        crate::wsl_gateway::wake_policy::override_wsl_running_for_test(idle_distro, true);
    crate::wsl_gateway::wake_policy::set_foreground_idle_for_test(
        idle_distro,
        Duration::from_secs(360),
    );
    let idle_cfg = WslConfig {
        distribution: idle_distro.into(),
        user: "elves-test".into(),
        executable: "/home/elves-test/.local/bin/claude".into(),
    };
    async fn seed_cached_quota_snap(
        claude: &Claude,
        cfg: &WslConfig,
        binding: &str,
        scope: &str,
        snap: &Value,
    ) {
        claude.quota_snapshots.publish(binding, scope, snap, false);
        claude.subscription_usage_cache.lock().await.insert(
            cfg.instance_id(),
            CachedUsage {
                config: cfg.clone(),
                checked: Instant::now() - Duration::from_secs(120),
                retained: Some(json!({
                    "ok": true,
                    "backend": "claude",
                    "instanceId": cfg.instance_id(),
                    "accountScope": scope,
                    "usage": snap,
                    "invalidate": false,
                    "queryError": Value::Null,
                })),
            },
        );
    }

    let idle_scope = claude_idle.bind_quota_account(&idle_cfg, &account, None);
    let idle_binding = crate::quota_snapshot::binding("claude", &idle_cfg);
    let idle_snap = json!({
        "source": "claude-native-usage",
        "observedAtMs": now_ms() - 180_000,
        "accountEmail": "stopped@example.test",
        "subscriptionType": "pro",
        "fiveHour": {"usedPercentage": 25.0, "resetsAt": now_ms() + 3_600_000},
        "sevenDay": {"usedPercentage": 12.0, "resetsAt": now_ms() + 86_400_000},
    });
    seed_cached_quota_snap(
        &claude_idle,
        &idle_cfg,
        &idle_binding,
        &idle_scope,
        &idle_snap,
    )
    .await;

    let paused = claude_idle
        .subscription_usage_with_mode(idle_cfg.clone(), true, false, false)
        .await
        .unwrap();
    assert_ne!(
        paused["refreshing"], true,
        "决策 1A：Running WSL 空闲 >= 5 分钟且未跨过 resetsAt 时必须暂停后台自动探测: {paused}"
    );
    assert_eq!(paused["usage"]["fiveHour"]["usedPercentage"], 25.0);

    // 跨过 resetsAt 时即便仍处于 5 分钟空闲，也必须立即恢复探测。
    let mut expired_snap = idle_snap.clone();
    expired_snap["fiveHour"]["resetsAt"] = json!(now_ms() - 5_000);
    seed_cached_quota_snap(
        &claude_idle,
        &idle_cfg,
        &idle_binding,
        &idle_scope,
        &expired_snap,
    )
    .await;
    // 先持锁观察是否触发刷新意图，避免后台真实调起无效 WSL CLI。
    let lock = crate::keyed_locks::keyed_lock(
        &claude_idle.locks,
        &format!("subscription-usage:{}", idle_cfg.instance_id()),
    )
    .await;
    let _hold = lock.lock().await;
    let resumed_on_reset = claude_idle
        .subscription_usage_with_mode(idle_cfg.clone(), true, false, false)
        .await
        .unwrap();
    assert_eq!(
        resumed_on_reset["refreshing"], true,
        "决策 1A：跨过 resetsAt 后后台轮询必须立即恢复探测: {resumed_on_reset}"
    );
    drop(_hold);

    // 恢复未过期快照后，手动刷新（manual_refresh=true）必须立即刷新并重置前台活跃时钟。
    seed_cached_quota_snap(
        &claude_idle,
        &idle_cfg,
        &idle_binding,
        &idle_scope,
        &idle_snap,
    )
    .await;
    let _hold2 = lock.lock().await;
    let resumed_manual = claude_idle
        .subscription_usage_with_mode(idle_cfg.clone(), true, false, true)
        .await
        .unwrap();
    assert_eq!(
        resumed_manual["refreshing"], true,
        "决策 1A：手动刷新必须立即绕过空闲静默恢复探测: {resumed_manual}"
    );
    assert!(
        crate::wsl_gateway::idle_duration(idle_distro) < Duration::from_secs(5),
        "手动刷新必须刷新发行版前台活跃时钟"
    );
    crate::wsl_gateway::wake_policy::clear_foreground_activity_for_test(idle_distro);
}
