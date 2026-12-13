use super::*;

#[test]
fn quota_identity_reads_only_agy_display_and_accepts_only_native_login_lines() {
    let dir = tempfile::tempdir().unwrap();
    let app = dir.path().join("app_storage.json");
    std::fs::write(
        dir.path().join("google_accounts.json"),
        r#"{"active":"wrong@example.test"}"#,
    )
    .unwrap();
    assert!(super::super::quota_identity::app_email(&app).is_none());
    std::fs::write(&app,r#"{"agy.onboarding.lastLoginUsername":"Right@example.test","other":{"email":"wrong@example.test"}}"#).unwrap();
    assert_eq!(
        super::super::quota_identity::app_email(&app).as_deref(),
        Some("right@example.test")
    );
    let login = super::super::quota_identity::authenticated_email;
    assert_eq!(login("I1128 11:48:23.781867 52 server_oauth.go:226] OAuth: authenticated successfully as cli@example.test").as_deref(),Some("cli@example.test"));
    assert!(login("a message] OAuth: authenticated successfully as wrong@example.test").is_none());
    assert!(login("I1128 11:48:23.781867 52 other.go:226] OAuth: authenticated successfully as wrong@example.test").is_none());

    let extract = super::super::quota_identity::extract_terminal_login_email;
    assert_eq!(
        extract("Open this link\n4/0Abco6...\nLogged in as junxin6376@gmail.com.\n").as_deref(),
        Some("junxin6376@gmail.com")
    );
    assert_eq!(
        extract("\x1b[32mLogged in as <Upper.User@Example.COM>.\x1b[0m\r\n").as_deref(),
        Some("upper.user@example.com")
    );
    assert_eq!(
        extract("I1210 02:05:19.123456 52 server_oauth.go:226] OAuth: authenticated successfully as oauth@example.test").as_deref(),
        Some("oauth@example.test")
    );
    assert!(extract("Logged in as not-an-email.").is_none());
    assert!(extract("https://accounts.google.com/o/oauth2/auth?code=4/0Abco6").is_none());
}

#[tokio::test]
async fn quota_identity_recovers_dual_channel_email_and_tier_without_deadlock() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let app = root.join("fixture-agy/app_storage.json");
    std::fs::create_dir(app.parent().unwrap()).unwrap();
    std::fs::write(
        &app,
        json!({"agy.onboarding.lastLoginUsername":"junxin6376@gmail.com"}).to_string(),
    )
    .unwrap();
    let cfg = EnvConfig {
        executable: std::env::current_exe()
            .unwrap()
            .to_string_lossy()
            .into_owned(),
        ..Default::default()
    };
    let service = Antigravity::open_for_test(root).unwrap();

    // 1. 复现线上事故链路：登出后先经无 stderr 邮箱的 ACP 拿到 Ultra，再由 TUI statusLine 确认邮箱，两者必须同时保留。
    let initial = service.quota_identity(&cfg).await;
    assert_eq!(initial.email.as_deref(), Some("junxin6376@gmail.com"));
    let logged_out = service
        .update_quota_identity(&cfg, Some((&initial.scope, None, None, true)))
        .await;
    assert!(logged_out.signed_out && logged_out.email.is_none() && logged_out.tier().is_none());

    let acp_recovered = service
        .update_quota_identity(
            &cfg,
            Some((&logged_out.scope, None, Some("Google AI Ultra"), false)),
        )
        .await;
    assert!(!acp_recovered.signed_out);
    assert!(acp_recovered.email.is_none());
    assert_eq!(
        acp_recovered.tier(),
        Some("Google AI Ultra"),
        "ACP 仅返回等级而无 stderr 邮箱时，不能丢弃官方等级"
    );
    assert_eq!(
        service.cached_account_profile(&cfg).await,
        (None, Some("Ultra".to_owned()))
    );

    let tui_confirmed = service
        .update_quota_identity(
            &cfg,
            Some((
                &acp_recovered.scope,
                Some("junxin6376@gmail.com".to_owned()),
                None,
                false,
            )),
        )
        .await;
    assert_eq!(tui_confirmed.email.as_deref(), Some("junxin6376@gmail.com"));
    assert_eq!(
        tui_confirmed.tier(),
        Some("Google AI Ultra"),
        "同一认证周期首次由 TUI 补齐邮箱时应保留刚获取的 ACP 等级"
    );
    assert_eq!(
        service.cached_account_profile(&cfg).await,
        (
            Some("junxin6376@gmail.com".to_owned()),
            Some("Ultra".to_owned())
        )
    );

    // 2. 确认已知邮箱换号时，必须清除旧账号等级，不能串号展示。
    let switched = service
        .update_quota_identity(
            &cfg,
            Some((
                &tui_confirmed.scope,
                Some("other@gmail.com".to_owned()),
                None,
                false,
            )),
        )
        .await;
    assert_eq!(switched.email.as_deref(), Some("other@gmail.com"));
    assert!(switched.tier().is_none(), "换号必须清除上一账号的订阅等级");
    assert_ne!(switched.scope, tui_confirmed.scope);

    // 3. 复现已落盘的半恢复空邮箱记录（desktop 有值、status=active、email/tier 全空）可经双通道自动自愈。
    let stuck_dir = tempfile::tempdir().unwrap();
    let stuck_root = stuck_dir.path();
    let stuck_app = stuck_root.join("fixture-agy/app_storage.json");
    std::fs::create_dir(stuck_app.parent().unwrap()).unwrap();
    std::fs::write(
        &stuck_app,
        json!({"agy.onboarding.lastLoginUsername":"junxin6376@gmail.com"}).to_string(),
    )
    .unwrap();
    let stuck_scope = format!("agy:{}:pending:stuck-scope-1", cfg.instance_id());
    crate::account_profile::upsert_active_account(
        stuck_root,
        crate::account_profile::AccountProfileRecord {
            profile_id: crate::account_profile::account_profile_id(
                &cfg.instance_id(),
                &stuck_scope,
            ),
            backend: "antigravity".to_owned(),
            instance_id: cfg.instance_id(),
            account_scope: stuck_scope,
            email: None,
            plan: None,
            subscription_type: None,
            status: "active".to_owned(),
            observed_at: 0,
            rpc_verified_at: 0,
            last_used_at: 1796004074272u64,
            metadata: json!({
                "config": cfg,
                "desktop": "junxin6376@gmail.com",
                "scope": "stuck-scope-1",
                "nativeAt": 0,
                "tier": null,
                "tierAt": 0,
                "changedAt": 1796004074272u64
            }),
        },
    )
    .unwrap();
    let stuck_service = Antigravity::open_for_test(stuck_root).unwrap();
    let loaded = stuck_service.quota_identity(&cfg).await;
    assert_eq!(loaded.scope, "stuck-scope-1");
    let after_acp = stuck_service
        .update_quota_identity(
            &cfg,
            Some((&loaded.scope, None, Some("Google AI Ultra"), false)),
        )
        .await;
    assert_eq!(after_acp.tier(), Some("Google AI Ultra"));
    let after_tui = stuck_service
        .update_quota_identity(
            &cfg,
            Some((
                &after_acp.scope,
                Some("junxin6376@gmail.com".to_owned()),
                None,
                false,
            )),
        )
        .await;
    assert_eq!(after_tui.email.as_deref(), Some("junxin6376@gmail.com"));
    assert_eq!(after_tui.tier(), Some("Google AI Ultra"));

    // 4. 账号与版本标签作为多端统一持久数据，超过 72 小时（例如 8 天）仍保留展示，
    // 仅标记需定期复核，绝不自动清空；重启重新打开仍完整复用。
    let aged_dir = tempfile::tempdir().unwrap();
    let aged_root = aged_dir.path();
    let wsl_cfg = EnvConfig {
        distribution: "Ubuntu".into(),
        user: "dev".into(),
        executable: "/usr/local/bin/agy".into(),
    };
    let eight_days_ago = now_ms().saturating_sub(8 * 24 * 60 * 60 * 1000);
    let aged_scope = format!("agy:{}:email:wsl.user@example.test", wsl_cfg.instance_id());
    crate::account_profile::upsert_active_account(
        aged_root,
        crate::account_profile::AccountProfileRecord {
            profile_id: crate::account_profile::account_profile_id(
                &wsl_cfg.instance_id(),
                &aged_scope,
            ),
            backend: "antigravity".to_owned(),
            instance_id: wsl_cfg.instance_id(),
            account_scope: aged_scope,
            email: Some("wsl.user@example.test".to_owned()),
            plan: Some("Ultra".to_owned()),
            subscription_type: Some("Google AI Ultra".to_owned()),
            status: "active".to_owned(),
            observed_at: eight_days_ago,
            rpc_verified_at: eight_days_ago,
            last_used_at: eight_days_ago,
            metadata: json!({
                "config": wsl_cfg,
                "desktop": null,
                "scope": "wsl-persistent-scope",
                "nativeAt": eight_days_ago,
                "tier": "Google AI Ultra",
                "tierAt": eight_days_ago,
                "changedAt": eight_days_ago
            }),
        },
    )
    .unwrap();
    let aged_service = Antigravity::open_for_test(aged_root).unwrap();
    let aged_identity = aged_service.quota_identity(&wsl_cfg).await;
    assert_eq!(
        aged_identity.email.as_deref(),
        Some("wsl.user@example.test")
    );
    assert_eq!(aged_identity.tier(), Some("Google AI Ultra"));
    assert!(aged_identity.needs_email_revalidate());
    assert!(aged_identity.needs_tier_revalidate());
    assert_eq!(
        aged_service
            .account_profile_for_settings(&wsl_cfg, false)
            .await,
        (
            Some("wsl.user@example.test".to_owned()),
            Some("Ultra".to_owned())
        ),
        "只读读取超过 72 小时的持久化账号与版本仍应直接复用展示"
    );
    let restarted_aged = Antigravity::open_for_test(aged_root).unwrap();
    assert_eq!(
        restarted_aged
            .account_profile_for_settings(&wsl_cfg, false)
            .await,
        (
            Some("wsl.user@example.test".to_owned()),
            Some("Ultra".to_owned())
        ),
        "重启应直接从正式表 account_profiles 恢复账号与版本"
    );
    // 验证全新实例（root）写入 SQLite 正式表（且多账号共存，不创建散落 JSON）。
    let root_accounts =
        crate::account_profile::list_account_profiles(root, &cfg.instance_id()).unwrap();
    assert!(
        root_accounts.len() >= 2,
        "同实例换号后应保留多个历史账号档案供切换不丢数据"
    );
    assert!(
        !root
            .join(format!(
                "antigravity-account-{}.json",
                elves_core::sha256_hex(&cfg.instance_id())
            ))
            .exists(),
        "统一存入 SQLite 后不得再生成散落 antigravity-account-*.json 文件"
    );
    service.release().await;
    stuck_service.release().await;
    aged_service.release().await;
    restarted_aged.release().await;
}

#[cfg(windows)]
#[tokio::test]
async fn settings_open_triggers_background_tier_and_email_fill_for_logged_in_antigravity() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let app = root.join("fixture-agy/app_storage.json");
    std::fs::create_dir(app.parent().unwrap()).unwrap();
    std::fs::write(
        &app,
        json!({"agy.onboarding.lastLoginUsername":"settings.user@example.test"}).to_string(),
    )
    .unwrap();
    let cli = root.join("fake-agy.cmd");
    std::fs::write(
        &cli,
        "@echo off\r\nif /I \"%~1\"==\"acp\" (\r\n  >>\"%~dp0acusage-calls.txt\" echo acp\r\n  powershell.exe -NoLogo -NoProfile -NonInteractive -File \"%~dp0fake-acp.ps1\"\r\n  exit /b %ERRORLEVEL%\r\n)\r\nif /I \"%~1\"==\"login\" (\r\n  echo Error: unexpected argument \"login\". 1>&2\r\n  exit /b 0\r\n)\r\n>>\"%~dp0starts.txt\" echo start\r\npowershell.exe -NoLogo -NoProfile -NonInteractive -File \"%~dp0fake.ps1\"\r\n",
    )
    .unwrap();
    std::fs::write(
        root.join("fake-acp.ps1"),
        r#"
while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  $req = $line | ConvertFrom-Json
  if ($req.method -eq 'initialize') {
    $resp = @{ jsonrpc='2.0'; id=$req.id; result=@{ protocolVersion=1; agentCapabilities=@{ _meta=@{ antigravity=@{ tier=$true } } } } }
  } elseif ($req.method -eq 'session/list') {
    $resp = @{ jsonrpc='2.0'; id=$req.id; result=@{ sessions=@() } }
  } elseif ($req.method -eq 'authenticate') {
    $resp = @{ jsonrpc='2.0'; id=$req.id; result=@{ _meta=@{ antigravity=@{ tier=@{ id='g1-ultra'; name='Google AI Ultra' } } } } }
  } else { continue }
  [Console]::Out.WriteLine(($resp | ConvertTo-Json -Depth 10 -Compress))
  [Console]::Out.Flush()
}
"#,
    )
    .unwrap();
    std::fs::write(
        root.join("fake.ps1"),
        r#"
$script:boot = $true
function Publish-Quota {
  $data = @{
    email = 'settings.user@example.test'
    agent_state = 'idle'
    conversation_id = ''
    quota = @{
      'gemini-5h' = @{ remaining_fraction = 0.8; reset_time = '1970-01-01T00:00:00Z' }
      'gemini-weekly' = @{ remaining_fraction = 0.7; reset_time = '1970-01-01T00:00:00Z' }
    }
  }
  if ($script:boot) { $data.quota = @{}; $data.email = ''; $script:boot = $false }
  [IO.File]::WriteAllText($env:ELVES_AGY_QUOTA_STATUS, ($data | ConvertTo-Json -Depth 10 -Compress), [Text.UTF8Encoding]::new($false))
}
[IO.File]::WriteAllText($env:ELVES_AGY_QUOTA_STATUS, '{"agent_state":"authenticating"}')
Start-Sleep -Milliseconds 120
Publish-Quota
$text = ''
while ($true) {
  $key = [Console]::ReadKey($true)
  if ([int]$key.KeyChar -eq 3) { exit }
  if ([int]$key.KeyChar -in 21,27) { $text = ''; continue }
  if ($key.Key -eq 'Enter') {
    if ($text -eq '/usage') {
      Publish-Quota
      [Console]::WriteLine('Models & Quota')
    }
    $text = ''
  } else { $text += $key.KeyChar }
}
"#,
    )
    .unwrap();
    let cfg = EnvConfig {
        executable: cli.to_string_lossy().into_owned(),
        ..Default::default()
    };
    let service = Antigravity::open_for_test(root).unwrap();
    // 未使用会话，直接打开设置页：先立即返回已知桌面邮箱，后台触发双通道补齐版本标签。
    let first = service.account_profile_for_settings(&cfg, true).await;
    assert_eq!(first, (Some("settings.user@example.test".to_owned()), None));
    let mut resolved = first;
    for _ in 0..80 {
        tokio::time::sleep(Duration::from_millis(100)).await;
        resolved = service.cached_account_profile(&cfg).await;
        if resolved.1.is_some() {
            break;
        }
    }
    assert_eq!(
        resolved,
        (
            Some("settings.user@example.test".to_owned()),
            Some("Ultra".to_owned())
        ),
        "设置页在未打开过会话时应主动后台补齐官方版本标签"
    );
    service.release().await;
}

#[cfg(windows)]
#[tokio::test]
async fn automatic_quota_reads_share_tui_and_isolate_accounts_and_failures() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let app = root.join("fixture-agy/app_storage.json");
    std::fs::create_dir(app.parent().unwrap()).unwrap();
    let set_user = |who: &str| {
        std::fs::write(
            &app,
            json!({"agy.onboarding.lastLoginUsername":who}).to_string(),
        )
        .unwrap()
    };
    let tier_file = root.join("tier.txt");
    let set_tier = |tier: &str| std::fs::write(&tier_file, tier).unwrap();
    set_user("first@example.test");
    set_tier("Google AI Ultra");
    let cli = root.join("fake-agy.cmd");
    // 隔离夹具分别模拟官方 TUI（只返回 email + quota，不含 plan_tier）、官方 ACP（返回 _meta.antigravity.tier、0 行 stderr）
    // 与不可用的 usage 兜底（便于本用例专注验证 TUI 复用与失败退避；usage 兜底成功链路见专用回归测试）。
    std::fs::write(
        &cli,
        "@echo off\r\nif /I \"%~1\"==\"acp\" (\r\n  >>\"%~dp0acusage-calls.txt\" echo acp\r\n  powershell.exe -NoLogo -NoProfile -NonInteractive -File \"%~dp0fake-acp.ps1\"\r\n  exit /b %ERRORLEVEL%\r\n)\r\nif /I \"%~1\"==\"login\" (\r\n  echo Error: unexpected argument \"login\". 1>&2\r\n  exit /b 0\r\n)\r\nif /I \"%~1\"==\"usage\" (\r\n  exit /b 1\r\n)\r\n>>\"%~dp0starts.txt\" echo start\r\npowershell.exe -NoLogo -NoProfile -NonInteractive -File \"%~dp0fake.ps1\"\r\n",
    )
    .unwrap();
    std::fs::write(
        root.join("fake-acp.ps1"),
        r#"
$tier = ([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'tier.txt'))).Trim()
while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  $req = $line | ConvertFrom-Json
  if ($req.method -eq 'initialize') {
    $resp = @{ jsonrpc='2.0'; id=$req.id; result=@{ protocolVersion=1; agentCapabilities=@{ _meta=@{ antigravity=@{ tier=$true } } } } }
  } elseif ($req.method -eq 'session/list') {
    if ($tier -eq 'fail') {
      $resp = @{ jsonrpc='2.0'; id=$req.id; error=@{ code=-32000; message='Authentication required' } }
    } else {
      $resp = @{ jsonrpc='2.0'; id=$req.id; result=@{ sessions=@() } }
    }
  } elseif ($req.method -eq 'authenticate') {
    if ([string]::IsNullOrEmpty($tier)) {
      $resp = @{ jsonrpc='2.0'; id=$req.id; result=@{} }
    } else {
      $resp = @{ jsonrpc='2.0'; id=$req.id; result=@{ _meta=@{ antigravity=@{ tier=@{ id='g1-tier'; name=$tier } } } } }
    }
  } else {
    continue
  }
  [Console]::Out.WriteLine(($resp | ConvertTo-Json -Depth 10 -Compress))
  [Console]::Out.Flush()
}
"#,
    )
    .unwrap();
    std::fs::write(root.join("fake.ps1"), r#"
$script:boot = $true
function Publish-Quota {
  $body = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'reply.json'))
  if ($body -eq 'error') { [Console]::WriteLine('Statusline Error'); return }
  $data = $body | ConvertFrom-Json
  $account = Get-Content (Join-Path $PSScriptRoot 'fixture-agy/app_storage.json') -Raw | ConvertFrom-Json
  $email = if ($data.status -eq 'ERROR') { '' } else { $account.'agy.onboarding.lastLoginUsername' }
  $data | Add-Member -NotePropertyName email -NotePropertyValue $email -Force
  $data | Add-Member -NotePropertyName agent_state -NotePropertyValue 'idle' -Force
  $data | Add-Member -NotePropertyName conversation_id -NotePropertyValue '' -Force
  if ($script:boot) { $data.quota = [pscustomobject]@{}; $data.email = ''; $script:boot = $false }
  [IO.File]::WriteAllText($env:ELVES_AGY_QUOTA_STATUS, ($data | ConvertTo-Json -Depth 12 -Compress), [Text.UTF8Encoding]::new($false))
}
[IO.File]::WriteAllText($env:ELVES_AGY_QUOTA_STATUS, '{"agent_state":"authenticating"}')
Start-Sleep -Milliseconds 150
Publish-Quota
$text = ''
while ($true) {
  $key = [Console]::ReadKey($true)
  if ([int]$key.KeyChar -eq 3) { exit }
  if ([int]$key.KeyChar -in 21,27) { $text = ''; continue }
  if ($key.Key -eq 'Enter') {
    if ($text -eq '/usage') {
      [IO.File]::AppendAllText((Join-Path $PSScriptRoot 'calls.txt'), "query`n")
      Publish-Quota
      [Console]::WriteLine('Models & Quota')
    }
    $text = ''
  } else { $text += $key.KeyChar }
}
"#).unwrap();
    let reply = root.join("reply.json");
    let valid = json!({"quota":{
        "gemini-5h":{"remaining_fraction":0.75,"reset_time":"1970-01-01T00:00:00Z"},
        "gemini-weekly":{"remaining_fraction":0.6,"reset_time":"1970-01-01T00:00:00Z"}}});
    std::fs::write(&reply, valid.to_string()).unwrap();
    let count = |name| {
        std::fs::read_to_string(root.join(name))
            .unwrap_or_default()
            .lines()
            .count()
    };
    let cfg = EnvConfig {
        executable: cli.to_string_lossy().into_owned(),
        ..Default::default()
    };
    let service = Antigravity::open_for_test(root).unwrap();
    let query = || service.subscription_usage(cfg.clone(), true, false, false);
    let wait_settled = || {
        let service = service.clone();
        let cfg = cfg.clone();
        async move {
            for _ in 0..80 {
                let res = service
                    .subscription_usage(cfg.clone(), true, false, false)
                    .await
                    .unwrap();
                if res["refreshing"] != true {
                    return res;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            panic!("AGY 后台异步刷新未在预期时间内完成")
        }
    };
    let (a, b) = tokio::join!(query(), query());
    let results = [a.unwrap(), b.unwrap()];
    let first = results
        .iter()
        .find(|r| r["refreshing"] == false && r["usage"].is_object())
        .cloned()
        .expect("首次并发请求中应由持锁方同步拿到完整额度");
    let second_concurrent = results
        .iter()
        .find(|r| r["refreshing"] == true)
        .or_else(|| results.get(1))
        .unwrap();
    assert!(
        first["cacheStatus"]["retryAfterMs"]
            .as_u64()
            .is_some_and(|ms| ms > 0 && ms <= 60_000)
    );
    if second_concurrent["refreshing"] == true {
        assert!(
            second_concurrent["cacheStatus"]["retryAfterMs"].is_null(),
            "已有首次查询持锁在途时并发请求应立即返回 refreshing=true 而不阻塞"
        );
    } else {
        assert_eq!(
            second_concurrent["usage"]["fiveHour"]["usedPercentage"],
            25.0
        );
    }
    assert_eq!(first["usage"]["fiveHour"]["usedPercentage"], 25.0);
    assert_eq!(first["usage"]["accountEmail"], "first@example.test");
    assert_eq!(first["usage"]["subscriptionType"], "Google AI Ultra");
    assert_eq!(first["profile"]["subscriptionType"], "Google AI Ultra");
    assert_eq!(first["refreshing"], false);
    assert_eq!(count("calls.txt"), 1, "自动并发请求只采集一次");
    assert_eq!(
        count("acusage-calls.txt"),
        1,
        "缺少 plan_tier 时通过 ACP 补齐一次订阅等级"
    );
    let cached_hit = query().await.unwrap();
    assert_eq!(cached_hit["refreshing"], false);
    assert!(
        cached_hit["cacheStatus"]["retryAfterMs"]
            .as_u64()
            .is_some_and(|ms| ms > 0 && ms <= 60_000)
    );
    assert_eq!(count("calls.txt"), 1);
    assert_eq!(count("acusage-calls.txt"), 1);
    service
        .quota_usage_cache
        .lock()
        .await
        .get_mut(&cfg.instance_id())
        .unwrap()
        .checked = Some(Instant::now() - USAGE_REFRESH);
    let kick = query().await.unwrap();
    assert_eq!(
        kick["refreshing"], true,
        "已有完整缓存到期时应立即返回旧值并转入后台异步刷新"
    );
    assert_eq!(
        kick["usage"]["observedAtMs"],
        first["usage"]["observedAtMs"]
    );
    let refreshed = wait_settled().await;
    assert_eq!(refreshed["usage"]["subscriptionType"], "Google AI Ultra");
    assert_eq!(count("calls.txt"), 2);
    assert_eq!(count("starts.txt"), 1, "到期自动查询复用同一 TUI");
    assert_eq!(
        count("acusage-calls.txt"),
        1,
        "同账号等级缓存有效时不重复启动 ACP"
    );
    service
        .quota_usage_cache
        .lock()
        .await
        .get_mut(&cfg.instance_id())
        .unwrap()
        .checked = Some(Instant::now() - USAGE_REFRESH);
    std::fs::write(&reply, "error").unwrap();
    let kick_fail = query().await.unwrap();
    assert_eq!(kick_fail["refreshing"], true);
    let failed = wait_settled().await;
    assert!(
        failed["cacheStatus"]["error"]["message"]
            .as_str()
            .unwrap()
            .contains("statusLine")
    );
    assert!(
        failed["cacheStatus"]["retryAfterMs"]
            .as_u64()
            .is_some_and(|ms| ms > 0 && ms <= FAILURE_RETRY.as_millis() as u64),
        "瞬时失败应按短退避（<= 15 秒）回传剩余退避时间: {failed}"
    );
    assert_eq!(
        failed["usage"]["observedAtMs"],
        refreshed["usage"]["observedAtMs"]
    );
    let attempts = count("calls.txt");
    assert_eq!(
        query().await.unwrap()["usage"]["observedAtMs"],
        failed["usage"]["observedAtMs"]
    );
    assert_eq!(
        count("calls.txt"),
        attempts,
        "瞬时失败退避期内自动轮询不重复采集"
    );
    // 验证手动展开在超过 5 秒最小防抖后允许立即重试并恢复正常数据。
    std::fs::write(&reply, valid.to_string()).unwrap();
    service
        .quota_usage_cache
        .lock()
        .await
        .get_mut(&cfg.instance_id())
        .unwrap()
        .checked = Some(Instant::now() - MANUAL_FAILURE_RETRY - Duration::from_secs(1));
    let manual_kick = service
        .subscription_usage(cfg.clone(), true, false, true)
        .await
        .unwrap();
    assert_eq!(
        manual_kick["refreshing"], true,
        "失败超过 5 秒后手动点击应立即启动后台重试"
    );
    let recovered = wait_settled().await;
    assert!(
        recovered["cacheStatus"]["error"].is_null(),
        "重试成功后应清除失败状态: {recovered}"
    );
    assert!(
        count("calls.txt") > attempts,
        "手动重试应触发新一轮真实 TUI 采集"
    );
    let old = service.quota_identity(&cfg).await;
    set_user("second@example.test");
    set_tier("Google AI Pro");
    let second = query().await.unwrap();
    assert_ne!(second["accountScope"], first["accountScope"]);
    assert_eq!(second["usage"]["accountEmail"], "second@example.test");
    assert_eq!(second["usage"]["subscriptionType"], "Google AI Pro");
    assert_eq!(
        count("acusage-calls.txt"),
        2,
        "换号后重新通过 ACP 补齐新账号等级"
    );
    assert!(count("starts.txt") >= 2, "换号后释放旧 TUI");
    assert!(service.read_quota_account_usage(&cfg, &old).await.is_null());
    // 验证 ACP 等级探测失败时不阻塞额度返回，并在 10 分钟内退避不重复启动 ACP。
    set_user("third@example.test");
    set_tier("fail");
    let third = query().await.unwrap();
    assert_eq!(third["usage"]["accountEmail"], "third@example.test");
    assert!(third["usage"]["subscriptionType"].is_null());
    assert_eq!(count("acusage-calls.txt"), 3);
    service
        .quota_usage_cache
        .lock()
        .await
        .get_mut(&cfg.instance_id())
        .unwrap()
        .checked = Some(Instant::now() - USAGE_REFRESH);
    let _ = query().await.unwrap();
    let third_again = wait_settled().await;
    assert_eq!(third_again["usage"]["accountEmail"], "third@example.test");
    assert_eq!(
        count("acusage-calls.txt"),
        3,
        "ACP 等级探测失败后在退避期内不重复触发"
    );
    service
        .quota_usage_cache
        .lock()
        .await
        .get_mut(&cfg.instance_id())
        .unwrap()
        .checked = Some(Instant::now() - USAGE_REFRESH);
    let mut signed_out = valid.clone();
    signed_out["status"] = json!("ERROR");
    std::fs::write(&reply, signed_out.to_string()).unwrap();
    let _ = query().await.unwrap();
    let out = wait_settled().await;
    assert!(
        out["profile"]["accountEmail"].is_null()
            && out["profile"]["subscriptionType"].is_null()
            && out["usage"].is_null()
    );
    assert_eq!(out["cacheStatus"]["error"]["kind"], "unauthenticated");
    service.release().await;
}

#[test]
fn quota_cooldown_distinguishes_normal_transient_failure_manual_retry_and_unauthenticated() {
    let cfg = EnvConfig::default();
    let entry = |age: Duration, failure: Value| CachedQuotaUsage {
        config: cfg.clone(),
        scope: "s1".into(),
        checked: Some(Instant::now() - age),
        retained: None,
        failure,
        tier_probe: None,
        cli_usage_unsupported: false,
        cli_login_status_unsupported: false,
    };
    let healthy = entry(Duration::from_secs(20), Value::Null);
    assert!(cached_quota_usage(Some(&healthy), &cfg, "s1", false).0);
    assert!(
        cached_quota_usage(Some(&healthy), &cfg, "s1", true).0,
        "健康缓存不受手动点击影响"
    );
    assert!(quota_retry_after_ms(&healthy).is_some_and(|ms| ms > 30_000 && ms <= 41_000));

    let transient = entry(
        Duration::from_secs(8),
        crate::cache::failure("query_failed", "timeout"),
    );
    assert!(
        cached_quota_usage(Some(&transient), &cfg, "s1", false).0,
        "瞬时失败 8 秒时仍在 15 秒自动退避内"
    );
    assert!(
        !cached_quota_usage(Some(&transient), &cfg, "s1", true).0,
        "瞬时失败超过 5 秒后手动点击允许立即重试"
    );
    assert!(quota_retry_after_ms(&transient).is_some_and(|ms| ms > 0 && ms <= 8_000));

    let transient_expired = entry(
        Duration::from_secs(16),
        crate::cache::failure("query_failed", "timeout"),
    );
    assert!(
        !cached_quota_usage(Some(&transient_expired), &cfg, "s1", false).0,
        "瞬时失败超过 15 秒自动恢复重试"
    );

    let unauth = entry(
        Duration::from_secs(20),
        crate::cache::failure("unauthenticated", "401"),
    );
    assert!(
        cached_quota_usage(Some(&unauth), &cfg, "s1", false).0,
        "未登录仍保持 60 秒自动退避"
    );
    assert!(
        !cached_quota_usage(Some(&unauth), &cfg, "s1", true).0,
        "未登录超过 5 秒后手动点击允许复核"
    );
}

#[cfg(windows)]
#[tokio::test]
#[ignore = "需要本机已登录官方 agy CLI 的真实双通道（TUI 邮箱/额度 + ACP 版本等级）联调验收"]
async fn live_real_local_agy_dual_channel_quota_email_and_tier() {
    if let Ok(service_exe) = std::env::var("ELVES_LIVE_AGY_SERVICE_EXE")
        && !service_exe.trim().is_empty()
    {
        let path = std::path::PathBuf::from(service_exe);
        assert!(
            path.is_file(),
            "指定的 elves.exe 不存在: {}",
            path.display()
        );
        crate::service::set_service_executable(path);
    }
    let exe = directories::BaseDirs::new()
        .unwrap()
        .data_local_dir()
        .join("agy/bin/agy.exe");
    assert!(exe.is_file(), "未找到本机官方 agy.exe: {}", exe.display());
    let dir = tempfile::tempdir().unwrap();
    let cfg = EnvConfig {
        executable: exe.to_string_lossy().into_owned(),
        ..Default::default()
    };
    // 预置空的半恢复账号记录，验证真实双通道可自动补齐邮箱与版本。
    let live_scope = format!("agy:{}:pending:live-stuck-scope", cfg.instance_id());
    crate::account_profile::upsert_active_account(
        dir.path(),
        crate::account_profile::AccountProfileRecord {
            profile_id: crate::account_profile::account_profile_id(&cfg.instance_id(), &live_scope),
            backend: "antigravity".to_owned(),
            instance_id: cfg.instance_id(),
            account_scope: live_scope,
            email: None,
            plan: None,
            subscription_type: None,
            status: "active".to_owned(),
            observed_at: 0,
            rpc_verified_at: 0,
            last_used_at: 1796004074272u64,
            metadata: json!({
                "config": cfg,
                "desktop": null,
                "scope": "live-stuck-scope",
                "nativeAt": 0,
                "tier": null,
                "tierAt": 0,
                "changedAt": 1796004074272u64
            }),
        },
    )
    .unwrap();
    let service = Antigravity::open_for_test(dir.path()).unwrap();
    let res = service
        .subscription_usage(cfg.clone(), true, false, false)
        .await
        .unwrap();
    let email = res["profile"]["accountEmail"].as_str().unwrap_or("");
    let tier = res["profile"]["subscriptionType"].as_str().unwrap_or("");
    assert!(email.contains('@'), "真实 TUI 应返回有效邮箱: {res}");
    assert!(!tier.is_empty(), "真实 ACP 应补齐有效订阅等级: {res}");
    assert_eq!(res["usage"]["accountEmail"].as_str(), Some(email));
    assert_eq!(res["usage"]["subscriptionType"].as_str(), Some(tier));
    assert!(
        res["usage"]["groups"]
            .as_array()
            .is_some_and(|g| !g.is_empty()),
        "真实 TUI 应返回非空额度分组: {res}"
    );
    let (cached_email, cached_plan) = service.cached_account_profile(&cfg).await;
    assert_eq!(cached_email.as_deref(), Some(email));
    assert!(cached_plan.as_deref().is_some_and(|p| !p.is_empty()));
    service.release().await;
}

#[cfg(windows)]
#[tokio::test]
#[ignore = "需要通过环境变量指定已登录官方 agy CLI 的 WSL 发行版（ELVES_LIVE_AGY_WSL_DISTRO / USER / EXE）进行真实双通道联调验收"]
async fn live_real_wsl_agy_dual_channel_quota_email_and_tier() {
    let distribution =
        std::env::var("ELVES_LIVE_AGY_WSL_DISTRO").expect("请设置 ELVES_LIVE_AGY_WSL_DISTRO");
    let user = std::env::var("ELVES_LIVE_AGY_WSL_USER").expect("请设置 ELVES_LIVE_AGY_WSL_USER");
    let executable =
        std::env::var("ELVES_LIVE_AGY_WSL_EXE").expect("请设置 ELVES_LIVE_AGY_WSL_EXE");
    let dir = tempfile::tempdir().unwrap();
    let cfg = EnvConfig {
        distribution,
        user,
        executable,
    };
    let live_scope = format!("agy:{}:pending:live-wsl-stuck-scope", cfg.instance_id());
    crate::account_profile::upsert_active_account(
        dir.path(),
        crate::account_profile::AccountProfileRecord {
            profile_id: crate::account_profile::account_profile_id(&cfg.instance_id(), &live_scope),
            backend: "antigravity".to_owned(),
            instance_id: cfg.instance_id(),
            account_scope: live_scope,
            email: None,
            plan: Some("Ultra".to_owned()),
            subscription_type: Some("Google AI Ultra".to_owned()),
            status: "active".to_owned(),
            observed_at: 1796004074272u64,
            rpc_verified_at: 1796004074272u64,
            last_used_at: 1796004074272u64,
            metadata: json!({
                "config": cfg,
                "desktop": null,
                "scope": "live-wsl-stuck-scope",
                "nativeAt": 0,
                "tier": "Google AI Ultra",
                "tierAt": 1796004074272u64,
                "changedAt": 0
            }),
        },
    )
    .unwrap();
    let service = Antigravity::open_for_test(dir.path()).unwrap();
    let res = service
        .subscription_usage(cfg.clone(), true, false, false)
        .await
        .unwrap();
    let email = res["profile"]["accountEmail"].as_str().unwrap_or("");
    let tier = res["profile"]["subscriptionType"].as_str().unwrap_or("");
    assert!(
        email.contains('@'),
        "WSL 真实 TUI 应跳过未信任主目录弹窗并返回有效邮箱: {res}"
    );
    assert!(!tier.is_empty(), "WSL 真实双通道应保留有效订阅等级: {res}");
    assert_eq!(res["usage"]["accountEmail"].as_str(), Some(email));
    assert_eq!(res["usage"]["subscriptionType"].as_str(), Some(tier));
    assert!(
        res["usage"]["groups"]
            .as_array()
            .is_some_and(|g| !g.is_empty()),
        "WSL 真实 TUI 应返回非空额度分组: {res}"
    );
    let (cached_email, cached_plan) = service.cached_account_profile(&cfg).await;
    assert_eq!(cached_email.as_deref(), Some(email));
    assert!(cached_plan.as_deref().is_some_and(|p| !p.is_empty()));
    service.release().await;
}

#[test]
fn isolated_cli_commands_preserve_program_and_wsl_login_environment() {
    let executable = std::env::current_exe().unwrap();
    let local = EnvConfig {
        executable: executable.to_string_lossy().into_owned(),
        ..EnvConfig::default()
    };
    let command = build_isolated_cli_command(&local).unwrap();
    assert_eq!(command.as_std().get_program(), executable.as_os_str());
    assert_eq!(command.as_std().get_args().count(), 0);
    assert!(
        command.as_std().get_envs().any(|(k, v)| {
            k == super::super::quota_tui::AGY_DISABLE_AUTO_UPDATE_ENV
                && v == Some(std::ffi::OsStr::new(
                    super::super::quota_tui::AGY_DISABLE_AUTO_UPDATE_VALUE,
                ))
        }),
        "本机隔离 CLI 命令必须禁用 AGY 自动更新"
    );
    if let Some(base) = directories::BaseDirs::new() {
        assert_eq!(command.as_std().get_current_dir(), Some(base.home_dir()));
    }
    #[cfg(windows)]
    {
        let config = EnvConfig {
            distribution: "fixture-distro".into(),
            user: "fixture-user".into(),
            executable: "/fixture/bin/agy".into(),
        };
        assert!(
            build_isolated_cli_command(&config).is_err(),
            "build_isolated_cli_command 已移除 WSL 旧分支，应拒绝 WSL 配置"
        );
        // 生产路径统一经 wsl_lifecycle::build_wsl_graceful_command 启动，验证登录环境与参数透传。
        let command = super::super::wsl_lifecycle::build_wsl_graceful_command(
            &config,
            "fixture-token",
            &["usage", "--json"],
        )
        .unwrap();
        assert_eq!(command.as_std().get_program(), "wsl.exe");
        let args: Vec<_> = command
            .as_std()
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            &args[..9],
            [
                "--distribution",
                "fixture-distro",
                "--user",
                "fixture-user",
                "--cd",
                "~",
                "--exec",
                "/bin/bash",
                "-lc",
            ]
        );
        assert!(
            args[9].contains("AGY_CLI_DISABLE_AUTO_UPDATE=true"),
            "WSL 包装脚本必须禁用 AGY 自动更新，实际：{}",
            args[9]
        );
        assert_eq!(
            &args[10..],
            ["--", "fixture-token", "/fixture/bin/agy", "usage", "--json"]
        );
        let (graceful_cmd, token) =
            build_graceful_isolated_cli_command(&config, &["models"]).unwrap();
        assert_eq!(graceful_cmd.as_std().get_program(), "wsl.exe");
        assert!(token.as_deref().is_some_and(|t| !t.is_empty()));
    }
}

#[cfg(windows)]
#[tokio::test]
async fn isolated_cli_is_windowless_and_preserves_stdio_and_failure_status() {
    use std::io::Read;
    use tokio::io::AsyncWriteExt;

    const STAGE: &str = "ELVES_AGY_HIDDEN_QUERY_TEST";
    const TEST: &str = "antigravity::usage::tests::isolated_cli_is_windowless_and_preserves_stdio_and_failure_status";
    if std::env::var(STAGE).as_deref() == Ok("leaf") {
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn GetConsoleWindow() -> isize;
        }
        assert_eq!(unsafe { GetConsoleWindow() }, 0, "后台查询不应创建控制台");
        let mut input = String::new();
        std::io::stdin().read_to_string(&mut input).unwrap();
        println!("hidden-query:{input}");
        eprintln!("hidden-query-error");
        std::process::exit(17);
    }
    let config = EnvConfig {
        executable: std::env::current_exe()
            .unwrap()
            .to_string_lossy()
            .into_owned(),
        ..EnvConfig::default()
    };
    let mut child = build_isolated_cli_command(&config)
        .unwrap()
        .args(["--exact", TEST, "--nocapture"])
        .env(STAGE, "leaf")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(b"query-payload")
        .await
        .unwrap();
    let output = tokio::time::timeout(Duration::from_secs(15), child.wait_with_output())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(output.status.code(), Some(17));
    assert!(String::from_utf8_lossy(&output.stdout).contains("hidden-query:query-payload"));
    assert!(String::from_utf8_lossy(&output.stderr).contains("hidden-query-error"));
}

#[test]
fn normalizes_cli_usage_groups_and_epoch_zero_reset_times() {
    let raw = json!({
        "status": "SUCCESS",
        "command": {
            "name": "usage",
            "data": {
                "groups": [
                    {
                        "name": "Gemini Models",
                        "description": "Gemini 4 Neon",
                        "buckets": [
                            {"id": "gemini-weekly", "window": "weekly", "remaining_fraction": 0.70188, "reset_time": "2026-12-03T07:09:10Z"},
                            {"id": "gemini-5h", "window": "5h", "remaining_fraction": 0.83749, "reset_time": "2026-11-26T17:09:10Z"}
                        ]
                    },
                    {
                        "name": "Claude and GPT models",
                        "description": "Claude Opus 5.5, GPT-OSS 120B",
                        "buckets": [
                            {"id": "3p-weekly", "window": "weekly", "remaining_fraction": 1.0, "reset_time": "1970-01-01T00:00:00Z"},
                            {"id": "3p-5h", "window": "5h", "remaining_fraction": 1.0, "reset_time": "1970-01-01T00:00:00Z"}
                        ]
                    }
                ]
            }
        }
    });
    let usage = normalize_cli_usage(&raw, 123456, true);
    assert_eq!(usage["source"], "antigravity-native-usage");
    assert!(
        usage["accountEmail"].is_null() && usage["subscriptionType"].is_null(),
        "额度结果不携带或推测身份，统一从当前账号缓存附加"
    );
    assert_eq!(usage["hostLocal"], true);
    let groups = usage["groups"].as_array().unwrap();
    assert_eq!(groups.len(), 2);
    assert_eq!(groups[0]["id"], "gemini");
    assert!((groups[0]["fiveHour"]["usedPercentage"].as_f64().unwrap() - 16.251).abs() < 1e-6);
    assert_eq!(groups[0]["fiveHour"]["resetsAt"], "2026-11-26T17:09:10Z");
    assert_eq!(groups[1]["id"], "thirdParty");
    assert_eq!(groups[1]["fiveHour"]["usedPercentage"], 0.0);
    assert!(
        groups[1]["fiveHour"]["resetsAt"].is_null(),
        "epoch 0 必须归一化为 null"
    );
    assert!(groups[1]["sevenDay"]["resetsAt"].is_null());
    let tui = normalize_tui_usage(
        &json!({"quota":{
            "gemini-5h":{"remaining_fraction":0.25,"reset_time":"2026-12-01T07:00:00Z"},
            "gemini-weekly":{"remaining_fraction":0.0,"reset_time":"2026-12-03T07:00:00Z"},
            "3p-5h":{"remaining_fraction":1.0,"reset_time":"1970-01-01T00:00:00Z"},
            "3p-weekly":{"remaining_fraction":0.8,"reset_time":"2026-12-03T14:00:00Z"},
            "ai-credits":{"remaining_amount":42}
        }}),
        123456,
        false,
    );
    let groups = tui["groups"].as_array().unwrap();
    assert_eq!(groups.len(), 2, "积分余额不能冒充 5h/7d 额度");
    assert_eq!(groups[0]["id"], "gemini", "TUI 分组顺序必须固定为左 Gemini");
    assert_eq!(
        groups[1]["id"], "thirdParty",
        "TUI 分组顺序必须固定为右 Claude · GPT"
    );
    let gemini = &groups[0];
    let third_party = &groups[1];
    assert_eq!(gemini["fiveHour"]["usedPercentage"], 75.0);
    assert_eq!(gemini["sevenDay"]["usedPercentage"], 100.0);
    assert_eq!(third_party["fiveHour"]["usedPercentage"], 0.0);
    assert!(third_party["fiveHour"]["resetsAt"].is_null());
    let windows = collect_active_windows(&usage);
    let earliest = windows.iter().map(|s| s.start_ms).min().unwrap();
    let latest = windows.iter().map(|s| s.start_ms).max().unwrap();
    assert_eq!(local_windows(&usage, earliest).len(), windows.len());
    assert!(
        local_windows(&usage, latest + 1).is_empty(),
        "本实例旧窗口跨换号时间时不能用于预测"
    );
}

#[test]
fn scans_local_transcript_windows_by_model_group_and_price_availability() {
    let dir = tempfile::tempdir().unwrap();
    let gemini = dir.path().join(".gemini");
    let logs = gemini
        .join("antigravity")
        .join("brain")
        .join("sess-1")
        .join(".system_generated")
        .join("logs");
    std::fs::create_dir_all(&logs).unwrap();
    std::fs::write(
        logs.join("transcript_full.jsonl"),
        [
            r#"{"type":"PLANNER_RESPONSE","created_at":"2026-11-26T14:00:00Z","model":"gemini-2.5-pro-high","input_tokens":1000,"cache_read_tokens":4000,"output_tokens":500,"content":"ok"}"#,
            r#"{"type":"PLANNER_RESPONSE","created_at":"2026-11-26T14:10:00Z","model":"claude-sonnet-4-5-high","input_tokens":2000,"cache_read_tokens":0,"output_tokens":300,"content":"hi"}"#,
        ]
        .join("\n"),
    )
    .unwrap();
    let end_ms = chrono::DateTime::parse_from_rfc3339("2026-11-26T17:00:00Z")
        .unwrap()
        .timestamp_millis() as u64;
    let now = chrono::DateTime::parse_from_rfc3339("2026-11-26T15:00:00Z")
        .unwrap()
        .timestamp_millis() as u64;
    let specs = vec![
        ActiveWindowSpec {
            group_id: "gemini".into(),
            window_key: "fiveHour".into(),
            start_ms: end_ms - 5 * 3600 * 1000,
            end_ms,
        },
        ActiveWindowSpec {
            group_id: "thirdParty".into(),
            window_key: "fiveHour".into(),
            start_ms: end_ms - 5 * 3600 * 1000,
            end_ms,
        },
    ];
    let prices = json!({
        "gemini-2.5-pro": {
            "input_cost_per_token": 0.00000125,
            "cache_read_input_token_cost": 0.0000003125,
            "output_cost_per_token": 0.00001
        }
    });
    let metrics = scan_local_transcript_windows(&gemini, &specs, &prices, now);
    assert_eq!(metrics["gemini:fiveHour"]["usedTokens"], 5500);
    assert!(metrics["gemini:fiveHour"]["usedCostUsd"].as_f64().unwrap() > 0.0);
    assert_eq!(metrics["thirdParty:fiveHour"]["usedTokens"], 2300);
    assert!(
        metrics["thirdParty:fiveHour"].get("usedCostUsd").is_none(),
        "缺少公开模型价格时保留真实 Token 统计且不伪造金额"
    );
}

#[test]
fn scans_local_transcript_windows_pricing_subagent_serving_tags_by_base_model() {
    // 2026-12-03 实测：5 小时窗口里子代理调用 `gemini-4-hydrogen-tiered-high` 缺价，整个窗口只剩 Token。
    let dir = tempfile::tempdir().unwrap();
    let gemini = dir.path().join(".gemini");
    let logs = gemini
        .join("antigravity")
        .join("brain")
        .join("sess-1")
        .join(".system_generated")
        .join("logs");
    std::fs::create_dir_all(&logs).unwrap();
    std::fs::write(
        logs.join("transcript_full.jsonl"),
        [
            r#"{"type":"PLANNER_RESPONSE","created_at":"2026-11-26T14:00:00Z","model":"gemini-4-neon-xhigh","input_tokens":1000,"cache_read_tokens":4000,"output_tokens":500,"content":"ok"}"#,
            r#"{"type":"PLANNER_RESPONSE","created_at":"2026-11-26T14:10:00Z","model":"gemini-4-hydrogen-tiered-high","input_tokens":2000,"cache_read_tokens":8000,"output_tokens":300,"content":"sub"}"#,
        ]
        .join("\n"),
    )
    .unwrap();
    let end_ms = chrono::DateTime::parse_from_rfc3339("2026-11-26T17:00:00Z")
        .unwrap()
        .timestamp_millis() as u64;
    let now = chrono::DateTime::parse_from_rfc3339("2026-11-26T15:00:00Z")
        .unwrap()
        .timestamp_millis() as u64;
    let specs = vec![ActiveWindowSpec {
        group_id: "gemini".into(),
        window_key: "fiveHour".into(),
        start_ms: end_ms - 5 * 3600 * 1000,
        end_ms,
    }];
    let prices = json!({
        "gemini-4-neon": {
            "input_cost_per_token": 3e-6,
            "cache_read_input_token_cost": 3e-7,
            "output_cost_per_token": 1.5e-5
        },
        "gemini-4-hydrogen": {
            "input_cost_per_token": 1.5e-6,
            "cache_read_input_token_cost": 7.5e-8,
            "output_cost_per_token": 7.5e-6
        }
    });
    let metrics = scan_local_transcript_windows(&gemini, &specs, &prices, now);
    let window = &metrics["gemini:fiveHour"];
    assert_eq!(window["usedTokens"], 15_800);
    let expected = 1000.0 * 3e-6
        + 4000.0 * 3e-7
        + 500.0 * 1.5e-5
        + 2000.0 * 1.5e-6
        + 8000.0 * 7.5e-8
        + 300.0 * 7.5e-6;
    let cost = window["usedCostUsd"]
        .as_f64()
        .expect("子代理调用按基础型号计价后窗口应有金额");
    assert!((cost - expected).abs() < 1e-12, "{window}");
}

#[tokio::test]
async fn subscription_usage_for_rechecks_cache_under_lock_and_avoids_blocking_after_failure_or_inflight()
 {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let cfg = EnvConfig {
        executable: root
            .join("missing-agy-for-test.exe")
            .to_string_lossy()
            .into_owned(),
        ..Default::default()
    };
    let service = Antigravity::open_for_test(root).unwrap();
    let initial = service.quota_identity(&cfg).await;
    let instance = cfg.instance_id();

    // 1. 已有其他请求持锁在途时（即使尚无完整快照），立即返回 refreshing=true，不阻塞等待锁。
    let lock = service.lock(&format!("quota-usage:{instance}")).await;
    let held = lock.clone().lock_owned().await;
    let inflight = tokio::time::timeout(
        Duration::from_millis(500),
        service.subscription_usage(cfg.clone(), true, false, false),
    )
    .await
    .expect("已有请求持锁在途时不得阻塞")
    .unwrap();
    assert_eq!(inflight["refreshing"], true);
    assert!(inflight["usage"].is_null());
    assert!(inflight["cacheStatus"]["retryAfterMs"].is_null());

    // 2. 持锁期间写入新鲜缓存后释放锁：后续调用在锁内复核应直接命中，不误设 refreshing=true。
    let binding = crate::quota_snapshot::binding("antigravity", &cfg);
    let fresh_usage = json!({
        "source": "antigravity-native-usage",
        "observedAtMs": now_ms(),
        "groups": [{
            "id": "gemini",
            "fiveHour": {"usedPercentage": 10.0, "resetsAt": null},
            "sevenDay": {"usedPercentage": 5.0, "resetsAt": null}
        }]
    });
    service
        .quota_snapshots
        .publish(&binding, &initial.scope, &fresh_usage, false);
    service.quota_usage_cache.lock().await.insert(
        instance.clone(),
        CachedQuotaUsage {
            config: cfg.clone(),
            scope: initial.scope.clone(),
            checked: Some(Instant::now()),
            retained: Some(fresh_usage),
            failure: Value::Null,
            tier_probe: None,
            cli_usage_unsupported: false,
            cli_login_status_unsupported: false,
        },
    );
    drop(held);
    let hit = service
        .subscription_usage(cfg.clone(), true, false, false)
        .await
        .unwrap();
    assert_eq!(hit["refreshing"], false);
    assert_eq!(
        hit["usage"]["groups"][0]["fiveHour"]["usedPercentage"],
        10.0
    );

    // 3. 首次无完整快照且已有过往失败记录、退避到期后：走后台异步刷新返回 refreshing=true，不同步阻塞。
    service.quota_snapshots.clear(&binding, &initial.scope);
    service.quota_usage_cache.lock().await.insert(
        instance.clone(),
        CachedQuotaUsage {
            config: cfg.clone(),
            scope: initial.scope.clone(),
            checked: Some(Instant::now() - FAILURE_RETRY - Duration::from_secs(1)),
            retained: None,
            failure: crate::cache::failure("query_failed", "tui timeout"),
            tier_probe: None,
            cli_usage_unsupported: false,
            cli_login_status_unsupported: false,
        },
    );
    let async_retry = tokio::time::timeout(
        Duration::from_millis(500),
        service.subscription_usage(cfg.clone(), true, false, false),
    )
    .await
    .expect("首次无快照且已有失败记录时应转入后台异步刷新而不阻塞")
    .unwrap();
    assert_eq!(async_retry["refreshing"], true);
    assert!(async_retry["usage"].is_null());

    service.release().await;
}

#[tokio::test]
async fn explicit_logout_clears_persisted_quota_snapshot_and_switch_back_refreshes_changed_at() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let app = root.join("fixture-agy/app_storage.json");
    std::fs::create_dir(app.parent().unwrap()).unwrap();
    let set_user = |who: &str| {
        std::fs::write(
            &app,
            json!({"agy.onboarding.lastLoginUsername": who}).to_string(),
        )
        .unwrap();
    };
    let cfg = EnvConfig {
        executable: root
            .join("missing-agy-for-test.exe")
            .to_string_lossy()
            .into_owned(),
        ..Default::default()
    };
    let binding = crate::quota_snapshot::binding("antigravity", &cfg);
    let service = Antigravity::open_for_test(root).unwrap();

    // 1. 账号 A 登录并写入 SQLite 持久化完整额度快照。
    set_user("alice@example.test");
    let id_a = service.quota_identity(&cfg).await;
    let id_a = service
        .update_quota_identity(
            &cfg,
            Some((
                &id_a.scope,
                Some("alice@example.test".to_owned()),
                Some("Google AI Pro"),
                false,
            )),
        )
        .await;
    let scope_a = id_a.scope.clone();
    let old_changed_at_a = id_a.changed_at;
    let now = now_ms();
    let snap_a = json!({
        "source": "antigravity-native-usage",
        "observedAtMs": now,
        "groups": [{
            "id": "gemini",
            "fiveHour": {"usedPercentage": 20.0, "resetsAt": null},
            "sevenDay": {"usedPercentage": 10.0, "resetsAt": null}
        }]
    });
    service
        .quota_snapshots
        .publish(&binding, &scope_a, &snap_a, false);
    assert!(
        service
            .quota_snapshots
            .persisted_record_for_scope(&binding, &scope_a)
            .is_some(),
        "账号 A 快照应已持久化到 SQLite"
    );

    // 2. 切到账号 B 并写入账号 B 的快照，保证同实例两账号共存。
    set_user("bob@example.test");
    let id_b = service.quota_identity(&cfg).await;
    let id_b = service
        .update_quota_identity(
            &cfg,
            Some((
                &id_b.scope,
                Some("bob@example.test".to_owned()),
                Some("Google AI Ultra"),
                false,
            )),
        )
        .await;
    let scope_b = id_b.scope.clone();
    assert_ne!(scope_a, scope_b);
    service
        .quota_snapshots
        .publish(&binding, &scope_b, &snap_a, false);
    assert!(
        service
            .quota_snapshots
            .persisted_record_for_scope(&binding, &scope_b)
            .is_some()
    );

    // 3. 切回历史账号 A（经 switched_to_stored）：必须更新 restored.changed_at 并持久化，
    //    确保切换前账号 B 产生的本地窗口被 local_windows 过滤掉。
    tokio::time::sleep(Duration::from_millis(15)).await;
    let before_switch_back = now_ms();
    set_user("alice@example.test");
    let back_to_a = service.quota_identity(&cfg).await;
    assert_eq!(back_to_a.email.as_deref(), Some("alice@example.test"));
    assert_eq!(back_to_a.scope, scope_a);
    assert!(
        back_to_a.changed_at >= before_switch_back && back_to_a.changed_at > old_changed_at_a,
        "多账号切回历史账号时必须刷新 changed_at: old={old_changed_at_a}, new={}",
        back_to_a.changed_at
    );
    let persisted_a = crate::account_profile::read_active_account(root, &cfg.instance_id())
        .unwrap()
        .unwrap();
    assert_eq!(
        persisted_a.metadata["changedAt"].as_u64(),
        Some(back_to_a.changed_at),
        "刷新后的 changed_at 必须持久化到 SQLite"
    );
    // 跨越切换时刻的旧 5h 窗口起点早于 back_to_a.changed_at，必须被 local_windows 过滤，防跨账号混算。
    let cross_window_end = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(
        (back_to_a.changed_at + 4 * 3600 * 1000) as i64,
    )
    .unwrap()
    .to_rfc3339();
    let cross_usage = json!({
        "source": "antigravity-native-usage",
        "observedAtMs": back_to_a.changed_at,
        "groups": [{
            "id": "gemini",
            "fiveHour": {"usedPercentage": 30.0, "resetsAt": cross_window_end},
            "sevenDay": {"usedPercentage": 10.0, "resetsAt": null}
        }]
    });
    assert!(
        local_windows(&cross_usage, back_to_a.changed_at).is_empty(),
        "跨越切回时刻的窗口不得使用本地转录推算"
    );

    // 4. 账号 A 显式登出：登出态对外必须立刻隐藏旧额度（新临时 scope 返回 Null），
    //    同时在 SQLite 中保留账号 A（供同邮箱掉线重登恢复预测）与账号 B 的历史快照，
    //    且重登同一邮箱 A 恢复原 scope 与 changed_at。
    let prev_changed_at_a = back_to_a.changed_at;
    let logged_out = service
        .update_quota_identity(&cfg, Some((&back_to_a.scope, None, None, true)))
        .await;
    assert!(logged_out.signed_out);
    assert_ne!(logged_out.scope, scope_a);
    assert!(
        service
            .quota_snapshots
            .get(&binding, &logged_out.scope)
            .is_null(),
        "显式登出态对外必须立刻隐藏原账号额度快照"
    );
    assert!(
        service
            .quota_snapshots
            .persisted_record_for_scope(&binding, &scope_a)
            .is_some(),
        "显式登出应保留已确认邮箱账号的 SQLite 历史快照以供同邮箱掉线重登无缝恢复"
    );
    assert!(
        service
            .quota_snapshots
            .persisted_record_for_scope(&binding, &scope_b)
            .is_some(),
        "显式登出账号 A 不得误删同实例账号 B 的持久化快照"
    );
    let relogin_same = service
        .update_quota_identity(
            &cfg,
            Some((
                &logged_out.scope,
                Some("alice@example.test".to_owned()),
                Some("Google AI Pro"),
                false,
            )),
        )
        .await;
    assert!(!relogin_same.signed_out);
    assert_eq!(
        relogin_same.scope, scope_a,
        "同邮箱掉线重登应恢复原 scope 以衔接历史预测"
    );
    assert_eq!(
        relogin_same.changed_at, prev_changed_at_a,
        "同邮箱掉线重登不得重复推进 changed_at 屏蔽未重置窗口"
    );
    assert!(
        service
            .quota_snapshots
            .get(&binding, &relogin_same.scope)
            .is_object(),
        "同邮箱重登后应立即恢复 SQLite 中的原账号额度快照"
    );

    service.release().await;
}

#[tokio::test]
async fn local_quota_cache_hits_when_five_hour_expired_and_seven_day_active() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let cfg = EnvConfig {
        executable: root
            .join("missing-agy-for-local-cache-test.exe")
            .to_string_lossy()
            .into_owned(),
        ..Default::default()
    };
    let service = Antigravity::open_for_test(root).unwrap();
    let mut owner = service.quota_identity(&cfg).await;
    let now = now_ms();
    owner.changed_at = now.saturating_sub(8 * 24 * 60 * 60 * 1000);
    let five_expired =
        chrono::DateTime::<chrono::Utc>::from_timestamp_millis((now - 60_000) as i64)
            .unwrap()
            .to_rfc3339();
    let seven_active = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(
        (now + 3 * 24 * 60 * 60 * 1000) as i64,
    )
    .unwrap()
    .to_rfc3339();
    let usage = json!({
        "source": "antigravity-native-usage",
        "observedAtMs": now - 6 * 60 * 60 * 1000,
        "historical": true,
        "groups": [{
            "id": "gemini",
            "fiveHour": {"usedPercentage": 80.0, "resetsAt": five_expired},
            "sevenDay": {"usedPercentage": 25.0, "resetsAt": seven_active}
        }]
    });

    assert_eq!(local_windows(&usage, owner.changed_at).len(), 2);
    let active_specs = active_local_window_specs(&usage, owner.changed_at, now);
    assert_eq!(active_specs.len(), 1);
    assert_eq!(active_specs[0].window_key, "sevenDay");

    let metrics = json!({
        "gemini:sevenDay": {
            "source": "antigravity-local-transcript",
            "usedTokens": 12345,
            "usedCostUsd": 0.42
        }
    });
    let usage_observed_at = usage["observedAtMs"].as_u64().unwrap();
    service.local_quota_cache.lock().await.insert(
        cfg.instance_id(),
        CachedLocalQuotaMetrics {
            config: cfg.clone(),
            scope: owner.scope.clone(),
            checked: Instant::now(),
            windows: serialize_window_specs(&active_specs),
            usage_observed_at,
            succeeded: true,
            retained: Some((now, metrics.clone())),
        },
    );

    assert_eq!(
        service.cached_local_quota_usage(&cfg, &owner, &usage).await,
        Some(metrics.clone()),
        "5h 已过期、7d 仍活跃时 cached_local_quota_usage 必须命中活跃窗口签名缓存"
    );
    assert_eq!(
        service.local_quota_usage(&cfg, &owner, &usage, true).await,
        metrics,
        "60 秒内且官方快照未推进时再次调用 local_quota_usage 必须命中缓存而不触发重扫"
    );
    assert_eq!(
        service.local_quota_usage(&cfg, &owner, &usage, false).await,
        metrics
    );
    assert!(
        !crate::public_prices::requested(root),
        "命中本地窗口缓存时不得请求公开价格表"
    );

    service.release().await;
}

#[test]
fn cli_usage_unauthenticated_classifier_ignores_boot_warnings_on_success() {
    let ok = json!({"status":"SUCCESS","command":{"name":"usage","data":{"groups":[]}}});
    assert!(
        !is_cli_usage_unauthenticated(
            Some(&ok),
            "W1204 12:52:39 error getting token source: You are not logged into Antigravity.",
            true,
        ),
        "agy 启动初期 stderr 固定会出现登录前告警，状态为 SUCCESS 且正常退出时不得误判未登录"
    );
    let err401 = json!({"status":"ERROR","error":{"code":401,"status":"UNAUTHENTICATED"}});
    assert!(is_cli_usage_unauthenticated(Some(&err401), "", true));
    let err_msg =
        json!({"status":"ERROR","error":{"message":"You are not logged into Antigravity."}});
    assert!(is_cli_usage_unauthenticated(Some(&err_msg), "", false));
    assert!(is_cli_usage_unauthenticated(
        None,
        "error: You are not logged into Antigravity.",
        false
    ));
    assert!(!is_cli_usage_unauthenticated(
        None,
        "transient network error",
        false
    ));
}

// 旧版 agy 不认识 `usage` 子命令时要识别出来并给出版本要求，而不是当成普通失败。
#[test]
fn old_agy_without_usage_subcommand_is_recognized() {
    assert!(cli_usage_subcommand_unsupported(
        "error: unexpected argument \"usage\" found\n"
    ));
    assert!(!cli_usage_subcommand_unsupported("temporary print failure"));
    assert!(!cli_usage_subcommand_unsupported(""));
}

#[test]
fn parse_cli_login_status_handles_1_5_28_signed_in_signed_out_and_legacy_1_5_27() {
    assert_eq!(
        parse_cli_login_status(
            true,
            Some(0),
            "Signed in as user@example.test (Google OAuth).\n",
            ""
        ),
        CliLoginStatus::Authenticated {
            email: Some("user@example.test".to_owned())
        }
    );
    // 1.5.27 实测退出码 0 但在 stderr 打印 unexpected argument "login"，绝不能误判为已登录。
    assert_eq!(
        parse_cli_login_status(true, Some(0), "", "Error: unexpected argument \"login\".\n"),
        CliLoginStatus::Unsupported
    );
    assert!(matches!(
        parse_cli_login_status(false, Some(1), "Not signed in.\n", ""),
        CliLoginStatus::Unauthenticated(_)
    ));
    // 即使 CLI 返回退出码 0，只要输出否定语义（含 ANSI 颜色转义）也必须判为未登录，绝不能因包含 "signed in" 误判为已登录。
    assert!(matches!(
        parse_cli_login_status(true, Some(0), "\x1b[33mNot signed in.\x1b[0m\n", ""),
        CliLoginStatus::Unauthenticated(_)
    ));
    assert_eq!(
        parse_cli_login_status(
            true,
            Some(0),
            "",
            "\x1b[31mError: unexpected argument \"login\".\x1b[0m\n"
        ),
        CliLoginStatus::Unsupported
    );
    assert!(matches!(
        parse_cli_login_status(false, Some(1), "", "dial tcp: i/o timeout"),
        CliLoginStatus::Failed(_)
    ));
    assert!(matches!(
        parse_cli_login_status(true, Some(0), "", ""),
        CliLoginStatus::Failed(_)
    ));
}

#[test]
fn cli_usage_stderr_summary_prefers_errors_and_redacts_tokens() {
    let stderr = "I1206 10:00:00.123456 1234 boot.go:10] booting\nE1206 10:00:01.000000 1234 net.go:42] request failed Bearer ya29.secret-token token=abc123\n";
    let summary = cli_usage_stderr_summary(stderr).unwrap();
    assert!(summary.contains("net.go:42"), "{summary}");
    assert!(summary.contains("Bearer [REDACTED]"), "{summary}");
    assert!(!summary.contains("ya29.secret-token"), "{summary}");
    assert!(!summary.contains("abc123"), "{summary}");
}

#[cfg(windows)]
#[tokio::test]
async fn quota_falls_back_to_print_usage_when_tui_fails_or_returns_incomplete() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let app = root.join("fixture-agy/app_storage.json");
    std::fs::create_dir(app.parent().unwrap()).unwrap();
    std::fs::write(
        &app,
        json!({"agy.onboarding.lastLoginUsername":"fallback@example.test"}).to_string(),
    )
    .unwrap();
    let cli = root.join("fake-agy.cmd");
    std::fs::write(
        &cli,
        "@echo off\r\nif /I \"%~1\"==\"acp\" goto :acp\r\nif /I \"%~1\"==\"usage\" goto :usage\r\nif /I \"%~1\"==\"login\" (echo Error: unexpected argument \"login\". 1>&2 & exit /b 0)\r\n>>\"%~dp0tui-starts.txt\" echo %AGY_CLI_DISABLE_AUTO_UPDATE%\r\npowershell.exe -NoLogo -NoProfile -NonInteractive -File \"%~dp0fake-tui.ps1\"\r\nexit /b %ERRORLEVEL%\r\n:acp\r\n>>\"%~dp0acusage-calls.txt\" echo acp\r\npowershell.exe -NoLogo -NoProfile -NonInteractive -File \"%~dp0fake-acp.ps1\"\r\nexit /b %ERRORLEVEL%\r\n:usage\r\n>>\"%~dp0usage-calls.txt\" echo %~1 %~2 %AGY_CLI_DISABLE_AUTO_UPDATE%\r\npowershell.exe -NoLogo -NoProfile -NonInteractive -File \"%~dp0fake-usage.ps1\"\r\nexit /b %ERRORLEVEL%\r\n",
    )
    .unwrap();
    std::fs::write(
        root.join("fake-acp.ps1"),
        r#"
while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  $req = $line | ConvertFrom-Json
  if ($req.method -eq 'initialize') {
    $resp = @{ jsonrpc='2.0'; id=$req.id; result=@{ protocolVersion=1; agentCapabilities=@{ _meta=@{ antigravity=@{ tier=$true } } } } }
  } elseif ($req.method -eq 'session/list') {
    $resp = @{ jsonrpc='2.0'; id=$req.id; result=@{ sessions=@() } }
  } elseif ($req.method -eq 'authenticate') {
    $resp = @{ jsonrpc='2.0'; id=$req.id; result=@{ _meta=@{ antigravity=@{ tier=@{ id='g1-pro'; name='Google AI Pro' } } } } }
  } else { continue }
  [Console]::Out.WriteLine(($resp | ConvertTo-Json -Depth 10 -Compress))
  [Console]::Out.Flush()
}
"#,
    )
    .unwrap();
    std::fs::write(
        root.join("fake-usage.ps1"),
        r#"
$mode = ([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'usage-mode.txt'))).Trim()
if ($mode -eq 'fail') {
  [Console]::Error.WriteLine('temporary print failure')
  exit 1
}
if ($mode -eq 'unauth') {
  [Console]::Out.WriteLine('{"status":"ERROR","error":{"code":401,"status":"UNAUTHENTICATED"}}')
  exit 1
}
$payload = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'usage-reply.json'))
[Console]::Out.WriteLine($payload)
exit 0
"#,
    )
    .unwrap();
    std::fs::write(
        root.join("fake-tui.ps1"),
        r#"
$script:boot = $true
function Publish-Tui {
  $mode = ([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'tui-mode.txt'))).Trim()
  if ($mode -eq 'error') { [Console]::WriteLine('Statusline Error'); return }
  $email = if ($mode -eq 'unauth') { '' } else { 'fallback@example.test' }
  $quota = if ($mode -eq 'incomplete') {
    @{ 'gemini-5h' = @{ remaining_fraction = 0.8; reset_time = '1970-01-01T00:00:00Z' } }
  } else {
    @{
      'gemini-5h' = @{ remaining_fraction = 0.6; reset_time = '1970-01-01T00:00:00Z' }
      'gemini-weekly' = @{ remaining_fraction = 0.5; reset_time = '1970-01-01T00:00:00Z' }
    }
  }
  $data = @{ email = $email; agent_state = 'idle'; conversation_id = ''; quota = $quota }
  if ($script:boot) { $data.quota = [pscustomobject]@{}; $data.email = ''; $script:boot = $false }
  [IO.File]::WriteAllText($env:ELVES_AGY_QUOTA_STATUS, ($data | ConvertTo-Json -Depth 12 -Compress), [Text.UTF8Encoding]::new($false))
}
[IO.File]::WriteAllText($env:ELVES_AGY_QUOTA_STATUS, '{"agent_state":"authenticating"}')
Start-Sleep -Milliseconds 120
Publish-Tui
$text = ''
while ($true) {
  $key = [Console]::ReadKey($true)
  if ([int]$key.KeyChar -eq 3) { exit }
  if ([int]$key.KeyChar -in 21,27) { $text = ''; continue }
  if ($key.Key -eq 'Enter') {
    if ($text -eq '/usage') {
      Publish-Tui
      [Console]::WriteLine('Models & Quota')
    }
    $text = ''
  } else { $text += $key.KeyChar }
}
"#,
    )
    .unwrap();

    let now_utc = chrono::Utc::now();
    let future_rfc3339 = |delta: chrono::Duration| {
        (now_utc + delta).to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
    };
    let p_valid = json!({
        "conversation_id": "",
        "status": "SUCCESS",
        "command": {
            "name": "usage",
            "data": {
                "groups": [
                    {
                        "name": "Gemini Models",
                        "buckets": [
                            {"id": "gemini-5h", "window": "5h", "remaining_fraction": 0.72, "reset_time": future_rfc3339(chrono::Duration::hours(3))},
                            {"id": "gemini-weekly", "window": "weekly", "remaining_fraction": 0.65, "reset_time": future_rfc3339(chrono::Duration::days(5))}
                        ]
                    },
                    {
                        "name": "Claude and GPT models",
                        "buckets": [
                            {"id": "3p-5h", "window": "5h", "remaining_fraction": 0.9, "reset_time": future_rfc3339(chrono::Duration::hours(2))},
                            {"id": "3p-weekly", "window": "weekly", "remaining_fraction": 0.8, "reset_time": future_rfc3339(chrono::Duration::days(4))}
                        ]
                    }
                ]
            }
        }
    });
    std::fs::write(root.join("usage-reply.json"), p_valid.to_string()).unwrap();
    let set_tui = |m: &str| std::fs::write(root.join("tui-mode.txt"), m).unwrap();
    let set_p = |m: &str| std::fs::write(root.join("usage-mode.txt"), m).unwrap();
    let lines = |name: &str| {
        std::fs::read_to_string(root.join(name))
            .unwrap_or_default()
            .lines()
            .map(str::trim)
            .map(str::to_owned)
            .collect::<Vec<_>>()
    };

    let cfg = EnvConfig {
        executable: cli.to_string_lossy().into_owned(),
        ..Default::default()
    };
    let service = Antigravity::open_for_test(root).unwrap();
    let wait_settled = || {
        let service = service.clone();
        let cfg = cfg.clone();
        async move {
            for _ in 0..100 {
                let res = service
                    .subscription_usage(cfg.clone(), true, false, false)
                    .await
                    .unwrap();
                if res["refreshing"] != true {
                    return res;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            panic!("AGY 后台刷新未在预期时间内完成")
        }
    };

    // 1. TUI 报 Statusline Error 时，自动通过 `agy usage --json` 兜底成功并补齐 ACP 订阅等级。
    set_tui("error");
    set_p("ok");
    let first = service
        .subscription_usage(cfg.clone(), true, false, false)
        .await
        .unwrap();
    assert_eq!(first["refreshing"], false);
    assert!(
        first["cacheStatus"]["error"].is_null(),
        "兜底成功后不应残留错误: {first}"
    );
    assert!(
        (first["usage"]["fiveHour"]["usedPercentage"]
            .as_f64()
            .unwrap()
            - 28.0)
            .abs()
            < 1e-6
    );
    assert_eq!(first["usage"]["accountEmail"], "fallback@example.test");
    assert_eq!(first["usage"]["subscriptionType"], "Google AI Pro");
    assert_eq!(
        lines("usage-calls.txt"),
        vec!["usage --json true".to_owned()],
        "兜底必须以 `usage --json` 触发一次且禁用自动更新"
    );
    assert_eq!(
        lines("tui-starts.txt"),
        vec!["true".to_owned()],
        "TUI 必须禁用自动更新"
    );

    // 2. TUI 恢复正常后，因尚未确认原生邮箱（native_at=0），本次先走 TUI 确认邮箱并落盘 native_at。
    set_tui("ok");
    service
        .quota_usage_cache
        .lock()
        .await
        .get_mut(&cfg.instance_id())
        .unwrap()
        .checked = Some(Instant::now() - USAGE_REFRESH);
    let _ = service
        .subscription_usage(cfg.clone(), true, false, false)
        .await
        .unwrap();
    let via_tui = wait_settled().await;
    assert!(via_tui["cacheStatus"]["error"].is_null());
    assert!(
        (via_tui["usage"]["fiveHour"]["usedPercentage"]
            .as_f64()
            .unwrap()
            - 40.0)
            .abs()
            < 1e-6
    );
    assert_eq!(
        lines("usage-calls.txt").len(),
        1,
        "首次确认邮箱阶段 TUI 正常时不调用 usage 兜底"
    );

    // 3. 邮箱已确认后，稳态到期刷新升级为直接走 `agy usage --json` 主通道（不触发 TUI）。
    set_tui("error");
    set_p("ok");
    service
        .quota_usage_cache
        .lock()
        .await
        .get_mut(&cfg.instance_id())
        .unwrap()
        .checked = Some(Instant::now() - USAGE_REFRESH);
    let _ = service
        .subscription_usage(cfg.clone(), true, false, false)
        .await
        .unwrap();
    let via_cli_primary = wait_settled().await;
    assert!(
        via_cli_primary["cacheStatus"]["error"].is_null(),
        "稳态 usage 主通道应成功: {via_cli_primary}"
    );
    assert!(
        (via_cli_primary["usage"]["fiveHour"]["usedPercentage"]
            .as_f64()
            .unwrap()
            - 28.0)
            .abs()
            < 1e-6
    );
    assert_eq!(
        lines("usage-calls.txt").len(),
        2,
        "邮箱确认后应直接走 usage 主通道"
    );

    // 4. 稳态 usage 主通道失败（非 401）时，自动回退 TUI；若 TUI 也失败，合并报错并带出脱敏 stderr 摘要。
    set_tui("error");
    set_p("fail");
    service
        .quota_usage_cache
        .lock()
        .await
        .get_mut(&cfg.instance_id())
        .unwrap()
        .checked = Some(Instant::now() - USAGE_REFRESH);
    let _ = service
        .subscription_usage(cfg.clone(), true, false, false)
        .await
        .unwrap();
    let both_failed = wait_settled().await;
    let err_msg = both_failed["cacheStatus"]["error"]["message"]
        .as_str()
        .unwrap_or("");
    assert!(
        err_msg.contains("temporary print failure") && err_msg.contains("TUI 兜底"),
        "错误须同时反映 usage 主通道 stderr 原因与 TUI 兜底失败: {err_msg}"
    );
    assert_eq!(
        both_failed["usage"]["observedAtMs"],
        via_cli_primary["usage"]["observedAtMs"]
    );
    assert_eq!(lines("usage-calls.txt").len(), 3);

    // 5. 稳态 usage 主通道明确返回 401 未登录时，立即进入 unauthenticated 并清空快照，不回退 TUI。
    set_tui("ok");
    set_p("unauth");
    service
        .quota_usage_cache
        .lock()
        .await
        .get_mut(&cfg.instance_id())
        .unwrap()
        .checked = Some(Instant::now() - USAGE_REFRESH);
    let _ = service
        .subscription_usage(cfg.clone(), true, false, false)
        .await
        .unwrap();
    let unauth = wait_settled().await;
    assert_eq!(unauth["cacheStatus"]["error"]["kind"], "unauthenticated");
    assert!(unauth["usage"].is_null());
    assert_eq!(
        lines("usage-calls.txt").len(),
        4,
        "usage 主通道已明确 401 时不得再回退 TUI"
    );

    // 6. 登出态重探在支持 `agy usage` 时先走秒级 CLI 探活，CLI 返回 401 时立即结束不拉起 30s TUI；
    //    当 CLI 已恢复成功但 TUI 补邮箱仍返回 401 时，同样严格标记 unauthenticated 不吞掉 401。
    set_tui("unauth");
    set_p("ok");
    service
        .quota_usage_cache
        .lock()
        .await
        .get_mut(&cfg.instance_id())
        .unwrap()
        .checked = Some(Instant::now() - USAGE_REFRESH);
    let _ = service
        .subscription_usage(cfg.clone(), true, false, false)
        .await
        .unwrap();
    let tui_unauth = wait_settled().await;
    assert_eq!(
        tui_unauth["cacheStatus"]["error"]["kind"],
        "unauthenticated"
    );
    assert!(tui_unauth["usage"].is_null());
    assert_eq!(
        lines("usage-calls.txt").len(),
        5,
        "登出态经 CLI 探活后若 TUI 返回 401 须严格标记 unauthenticated"
    );

    service.release().await;
}

#[cfg(windows)]
#[tokio::test]
async fn quota_cli_unsupported_falls_back_to_tui_and_caches_until_version_invalidated() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let app = root.join("fixture-agy/app_storage.json");
    std::fs::create_dir(app.parent().unwrap()).unwrap();
    std::fs::write(
        &app,
        json!({"agy.onboarding.lastLoginUsername":"legacy@example.test"}).to_string(),
    )
    .unwrap();
    let cli = root.join("fake-agy.cmd");
    std::fs::write(
        &cli,
        "@echo off\r\nif /I \"%~1\"==\"acp\" goto :acp\r\nif /I \"%~1\"==\"usage\" goto :usage\r\nif /I \"%~1\"==\"login\" (echo Error: unexpected argument \"login\". 1>&2 & exit /b 0)\r\npowershell.exe -NoLogo -NoProfile -NonInteractive -File \"%~dp0fake-tui.ps1\"\r\nexit /b %ERRORLEVEL%\r\n:acp\r\npowershell.exe -NoLogo -NoProfile -NonInteractive -File \"%~dp0fake-acp.ps1\"\r\nexit /b %ERRORLEVEL%\r\n:usage\r\n>>\"%~dp0usage-calls.txt\" echo usage\r\npowershell.exe -NoLogo -NoProfile -NonInteractive -File \"%~dp0fake-usage.ps1\"\r\nexit /b %ERRORLEVEL%\r\n",
    )
    .unwrap();
    std::fs::write(
        root.join("fake-acp.ps1"),
        r#"
while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  $req = $line | ConvertFrom-Json
  if ($req.method -eq 'initialize') {
    $resp = @{ jsonrpc='2.0'; id=$req.id; result=@{ protocolVersion=1; agentCapabilities=@{ _meta=@{ antigravity=@{ tier=$true } } } } }
  } elseif ($req.method -eq 'session/list') {
    $resp = @{ jsonrpc='2.0'; id=$req.id; result=@{ sessions=@() } }
  } elseif ($req.method -eq 'authenticate') {
    $resp = @{ jsonrpc='2.0'; id=$req.id; result=@{ _meta=@{ antigravity=@{ tier=@{ id='g1-pro'; name='Google AI Pro' } } } } }
  } else { continue }
  [Console]::Out.WriteLine(($resp | ConvertTo-Json -Depth 10 -Compress))
  [Console]::Out.Flush()
}
"#,
    )
    .unwrap();
    std::fs::write(
        root.join("fake-usage.ps1"),
        r#"
$mode = ([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'usage-mode.txt'))).Trim()
if ($mode -eq 'unsupported') {
  [Console]::Error.WriteLine('Error: unexpected argument "usage" found')
  exit 2
}
$payload = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'usage-reply.json'))
[Console]::Out.WriteLine($payload)
exit 0
"#,
    )
    .unwrap();
    std::fs::write(
        root.join("fake-tui.ps1"),
        r#"
$script:boot = $true
function Publish-Tui {
  $data = @{
    email = 'legacy@example.test'
    agent_state = 'idle'
    conversation_id = ''
    quota = @{
      'gemini-5h' = @{ remaining_fraction = 0.6; reset_time = '1970-01-01T00:00:00Z' }
      'gemini-weekly' = @{ remaining_fraction = 0.5; reset_time = '1970-01-01T00:00:00Z' }
    }
  }
  if ($script:boot) { $data.quota = [pscustomobject]@{}; $data.email = ''; $script:boot = $false }
  [IO.File]::WriteAllText($env:ELVES_AGY_QUOTA_STATUS, ($data | ConvertTo-Json -Depth 12 -Compress), [Text.UTF8Encoding]::new($false))
}
[IO.File]::WriteAllText($env:ELVES_AGY_QUOTA_STATUS, '{"agent_state":"authenticating"}')
Start-Sleep -Milliseconds 120
Publish-Tui
$text = ''
while ($true) {
  $key = [Console]::ReadKey($true)
  if ([int]$key.KeyChar -eq 3) { exit }
  if ([int]$key.KeyChar -in 21,27) { $text = ''; continue }
  if ($key.Key -eq 'Enter') {
    if ($text -eq '/usage') {
      Publish-Tui
      [Console]::WriteLine('Models & Quota')
    }
    $text = ''
  } else { $text += $key.KeyChar }
}
"#,
    )
    .unwrap();
    let now_utc = chrono::Utc::now();
    let future =
        |d: chrono::Duration| (now_utc + d).to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    std::fs::write(
        root.join("usage-reply.json"),
        json!({
            "conversation_id": "",
            "status": "SUCCESS",
            "command": {
                "name": "usage",
                "data": {
                    "groups": [{
                        "name": "Gemini Models",
                        "buckets": [
                            {"id": "gemini-5h", "window": "5h", "remaining_fraction": 0.85, "reset_time": future(chrono::Duration::hours(3))},
                            {"id": "gemini-weekly", "window": "weekly", "remaining_fraction": 0.75, "reset_time": future(chrono::Duration::days(5))}
                        ]
                    }]
                }
            }
        })
        .to_string(),
    )
    .unwrap();
    std::fs::write(root.join("usage-mode.txt"), "unsupported").unwrap();

    let cfg = EnvConfig {
        executable: cli.to_string_lossy().into_owned(),
        ..Default::default()
    };
    let service = Antigravity::open_for_test(root).unwrap();
    let wait_settled = || {
        let service = service.clone();
        let cfg = cfg.clone();
        async move {
            for _ in 0..100 {
                let res = service
                    .subscription_usage(cfg.clone(), true, false, false)
                    .await
                    .unwrap();
                if res["refreshing"] != true {
                    return res;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            panic!("AGY 后台刷新未在预期时间内完成")
        }
    };
    let usage_calls = || {
        std::fs::read_to_string(root.join("usage-calls.txt"))
            .unwrap_or_default()
            .lines()
            .count()
    };

    // 1. 首次走 TUI 确认邮箱（40% 已用）。
    let first = service
        .subscription_usage(cfg.clone(), true, false, false)
        .await
        .unwrap();
    assert!(
        (first["usage"]["fiveHour"]["usedPercentage"]
            .as_f64()
            .unwrap()
            - 40.0)
            .abs()
            < 1e-6
    );
    assert_eq!(usage_calls(), 0);

    // 2. 第二次尝试 usage 主通道，遇到旧版 `unexpected argument "usage"` 自动回退 TUI 并缓存不支持标记。
    service
        .quota_usage_cache
        .lock()
        .await
        .get_mut(&cfg.instance_id())
        .unwrap()
        .checked = Some(Instant::now() - USAGE_REFRESH);
    let _ = service
        .subscription_usage(cfg.clone(), true, false, false)
        .await
        .unwrap();
    let second = wait_settled().await;
    assert!(second["cacheStatus"]["error"].is_null());
    assert_eq!(usage_calls(), 1);

    // 3. 第三次到期刷新不再浪费冷启 `agy usage`，直接走 TUI。
    service
        .quota_usage_cache
        .lock()
        .await
        .get_mut(&cfg.instance_id())
        .unwrap()
        .checked = Some(Instant::now() - USAGE_REFRESH);
    let _ = service
        .subscription_usage(cfg.clone(), true, false, false)
        .await
        .unwrap();
    let third = wait_settled().await;
    assert!(third["cacheStatus"]["error"].is_null());
    assert_eq!(
        usage_calls(),
        1,
        "已标记旧版不支持时不应重复调用 `agy usage`"
    );

    // 4. 模拟 `agy update` 升级后失效版本缓存，再次刷新重新切回 `agy usage --json` 主通道（15% 已用）。
    std::fs::write(root.join("usage-mode.txt"), "ok").unwrap();
    service.invalidate_version_caches(&cfg.instance_id()).await;
    service
        .quota_usage_cache
        .lock()
        .await
        .get_mut(&cfg.instance_id())
        .unwrap()
        .checked = Some(Instant::now() - USAGE_REFRESH);
    let _ = service
        .subscription_usage(cfg.clone(), true, false, false)
        .await
        .unwrap();
    let fourth = wait_settled().await;
    assert!(fourth["cacheStatus"]["error"].is_null());
    assert!(
        (fourth["usage"]["fiveHour"]["usedPercentage"]
            .as_f64()
            .unwrap()
            - 15.0)
            .abs()
            < 1e-6
    );
    assert_eq!(
        usage_calls(),
        2,
        "升级清理版本缓存后应恢复 `agy usage --json` 主通道"
    );

    service.release().await;
}

#[tokio::test]
async fn token_001_first_email_discovery_keeps_changed_at_zero_while_real_switch_updates() {
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::open_for_test(dir.path()).unwrap();
    let cfg = EnvConfig {
        distribution: "wsl-test".into(),
        user: "tester".into(),
        executable: "/usr/bin/agy".into(),
    };
    // 1. WSL / 纯 CLI 实例无桌面邮箱文件，首次由 CLI 确认邮箱（None -> Some）不应视作换号，changed_at 保持 0。
    let initial = ag.quota_identity(&cfg).await;
    let first = ag
        .update_quota_identity(
            &cfg,
            Some((
                initial.scope.as_str(),
                Some("wsl@example.test".into()),
                Some("Google AI Pro"),
                false,
            )),
        )
        .await;
    assert_eq!(first.email.as_deref(), Some("wsl@example.test"));
    assert_eq!(
        first.changed_at, 0,
        "首次确认登录邮箱不能设置 changed_at，否则长达 7 天的活跃窗口全被过滤"
    );
    let five_reset = (chrono::Utc::now() + chrono::Duration::hours(1)).to_rfc3339();
    let seven_reset = (chrono::Utc::now() + chrono::Duration::days(1)).to_rfc3339();
    let usage = json!({
        "groups": [{
            "id": "gemini",
            "fiveHour": {"usedPercentage": 10.0, "resetsAt": five_reset},
            "sevenDay": {"usedPercentage": 20.0, "resetsAt": seven_reset}
        }]
    });
    assert_eq!(local_windows(&usage, first.changed_at).len(), 2);

    // 2. 真正切换到另一账号时，changed_at 必须刷新到当前时间以过滤旧账号历史窗口。
    let switched = ag
        .update_quota_identity(
            &cfg,
            Some((
                first.scope.as_str(),
                Some("other@example.test".into()),
                Some("Google AI Pro"),
                false,
            )),
        )
        .await;
    assert!(switched.changed_at > 0);
    assert!(local_windows(&usage, switched.changed_at).is_empty());

    // 3. 显式登出并重新登录同一邮箱时，恢复登出前的 scope 与 changed_at 保留未重置窗口统计；
    //    登出后换登不同邮箱时，changed_at 必须推进以隔离跨账号本地转录。
    let logged_out = ag
        .update_quota_identity(&cfg, Some((switched.scope.as_str(), None, None, true)))
        .await;
    assert!(logged_out.signed_out);
    assert!(logged_out.changed_at > 0);
    let relogin_same = ag
        .update_quota_identity(
            &cfg,
            Some((
                logged_out.scope.as_str(),
                Some("other@example.test".into()),
                Some("Google AI Pro"),
                false,
            )),
        )
        .await;
    assert!(!relogin_same.signed_out);
    assert_eq!(relogin_same.scope, switched.scope);
    assert_eq!(relogin_same.changed_at, switched.changed_at);

    let logged_out_2 = ag
        .update_quota_identity(&cfg, Some((relogin_same.scope.as_str(), None, None, true)))
        .await;
    assert!(logged_out_2.signed_out);
    let relogin_other = ag
        .update_quota_identity(
            &cfg,
            Some((
                logged_out_2.scope.as_str(),
                Some("third@example.test".into()),
                Some("Google AI Ultra"),
                false,
            )),
        )
        .await;
    assert!(!relogin_other.signed_out);
    assert_ne!(relogin_other.scope, switched.scope);
    assert!(relogin_other.changed_at >= logged_out_2.changed_at);
}

#[test]
fn token_001_local_transcript_window_scan_dedup_rewind_stale_dir_unreachable_and_pricing() {
    let dir = tempfile::tempdir().unwrap();
    let end_ms = chrono::DateTime::parse_from_rfc3339("2026-11-26T17:00:00Z")
        .unwrap()
        .timestamp_millis() as u64;
    let now = chrono::DateTime::parse_from_rfc3339("2026-11-26T15:00:00Z")
        .unwrap()
        .timestamp_millis() as u64;
    let specs = vec![
        ActiveWindowSpec {
            group_id: "gemini".into(),
            window_key: "fiveHour".into(),
            start_ms: end_ms - 5 * 3600 * 1000,
            end_ms,
        },
        ActiveWindowSpec {
            group_id: "thirdParty".into(),
            window_key: "fiveHour".into(),
            start_ms: end_ms - 5 * 3600 * 1000,
            end_ms,
        },
    ];
    let prices = json!({
        "gemini/gemini-4-neon": {
            "input_cost_per_token": 3e-6,
            "output_cost_per_token": 1.5e-5,
            "output_cost_per_reasoning_token": 1.5e-5,
            "cache_read_input_token_cost": 1.5e-7
        },
        "claude-no-cache-price": {
            "input_cost_per_token": 3e-6,
            "output_cost_per_token": 1.5e-5
        }
    });

    // 1. 不可达根目录绝不能伪造 0 Token / $0.00。
    let missing_root = dir.path().join("unreachable-gemini");
    assert!(scan_local_transcript_windows(&missing_root, &specs, &prices, now).is_null());

    // 2. 旧/空的 antigravity 目录不能遮盖较新的 antigravity-cli 转录；
    //    同分支重复 step_index 覆写去重，/rewind 后复用的 step_index 分别计入物理消耗；
    //    空/未知模型不归入 gemini 污染计费。
    let gemini = dir.path().join(".gemini");
    let stale_logs = gemini
        .join("antigravity")
        .join("brain")
        .join("sess-dup")
        .join(".system_generated")
        .join("logs");
    let cli_logs = gemini
        .join("antigravity-cli")
        .join("brain")
        .join("sess-dup")
        .join(".system_generated")
        .join("logs");
    std::fs::create_dir_all(&stale_logs).unwrap();
    std::fs::create_dir_all(&cli_logs).unwrap();
    let stale_path = stale_logs.join("transcript_full.jsonl");
    std::fs::write(
        &stale_path,
        "{\"type\":\"USER_INPUT\",\"step_index\":0,\"content\":\"old\"}\n",
    )
    .unwrap();
    std::fs::OpenOptions::new()
        .write(true)
        .open(&stale_path)
        .unwrap()
        .set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_millis(now - 3_600_000))
        .unwrap();

    let cli_path = cli_logs.join("transcript_full.jsonl");
    let cli_rows = [
        // 首轮：step 1 先落盘流式半行（缺 output_tokens），再落盘完整终态行（1000+2000+100=3100），
        // 后行必须能治愈先行，绝不误杀整个 5h/7d 活跃窗口；再重放更小流式快照也不得覆盖。
        r#"{"type":"USER_INPUT","step_index":0,"created_at":"2026-11-26T14:00:00Z","content":"hi"}"#,
        r#"{"type":"PLANNER_RESPONSE","step_index":1,"created_at":"2026-11-26T14:00:01Z","model":"gemini-4-neon-high","input_tokens":1000}"#,
        r#"{"type":"PLANNER_RESPONSE","step_index":1,"created_at":"2026-11-26T14:00:02Z","model":"gemini-4-neon-high","input_tokens":1000,"cache_read_tokens":2000,"output_tokens":10}"#,
        r#"{"type":"PLANNER_RESPONSE","step_index":1,"created_at":"2026-11-26T14:00:03Z","model":"gemini-4-neon-high","input_tokens":1000,"cache_read_tokens":2000,"output_tokens":100}"#,
        // /rewind 回到 step 0 后重发：新分支的 step 1 是独立物理 API 调用（500+0+50=550），不能覆盖旧分支 step 1
        r#"{"type":"USER_INPUT","step_index":0,"created_at":"2026-11-26T14:05:00Z","content":"hi edited"}"#,
        r#"{"type":"PLANNER_RESPONSE","step_index":1,"created_at":"2026-11-26T14:05:02Z","model":"google/gemini-4-neon-high","input_tokens":500,"cache_read_tokens":0,"output_tokens":50}"#,
        // 空/未知模型不得误归 gemini 组
        r#"{"type":"PLANNER_RESPONSE","step_index":2,"created_at":"2026-11-26T14:06:00Z","model":"","input_tokens":9999,"cache_read_tokens":0,"output_tokens":1}"#,
        r#"{"type":"PLANNER_RESPONSE","step_index":3,"created_at":"2026-11-26T14:06:05Z","model":"unknown-model-x","input_tokens":9999,"cache_read_tokens":0,"output_tokens":1}"#,
        // 缺失 cache_read_input_token_cost 的模型带 cache_read>0 时，计费必须返回 null（绝不按 input 单价 10 倍高估）
        r#"{"type":"PLANNER_RESPONSE","step_index":4,"created_at":"2026-11-26T14:07:00Z","model":"claude-no-cache-price","input_tokens":100,"cache_read_tokens":500,"output_tokens":20}"#,
    ];
    std::fs::write(&cli_path, cli_rows.join("\n") + "\n").unwrap();
    std::fs::OpenOptions::new()
        .write(true)
        .open(&cli_path)
        .unwrap()
        .set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_millis(now))
        .unwrap();

    let scanned = scan_local_transcript_windows(&gemini, &specs, &prices, now);
    assert_eq!(scanned["gemini:fiveHour"]["usedTokens"], 3100 + 550);
    let expected_gemini_cost =
        (1000.0 * 3e-6 + 2000.0 * 1.5e-7 + 100.0 * 1.5e-5) + (500.0 * 3e-6 + 50.0 * 1.5e-5);
    let actual_gemini_cost = scanned["gemini:fiveHour"]["usedCostUsd"].as_f64().unwrap();
    assert!((actual_gemini_cost - expected_gemini_cost).abs() < 1e-12);
    // thirdParty 仅计入 claude-no-cache-price 的 620 Token，且因缺失 cache_read 单价，费用必须为 null
    assert_eq!(scanned["thirdParty:fiveHour"]["usedTokens"], 620);
    assert!(scanned["thirdParty:fiveHour"]["usedCostUsd"].is_null());

    // 3. 路由与 Bedrock 前缀分类、CHECKPOINT 摘要计入，以及历史坏行仅隔离 7d 而不毒化 5h。
    assert_eq!(classify_model_group("models/gemini-4-neon"), Some("gemini"));
    assert_eq!(
        classify_model_group("us.anthropic.claude-sonnet-4-5-v1:0"),
        Some("thirdParty")
    );
    let bad_old_logs = gemini
        .join("antigravity-cli")
        .join("brain")
        .join("sess-old-bad")
        .join(".system_generated")
        .join("logs");
    std::fs::create_dir_all(&bad_old_logs).unwrap();
    let bad_old_path = bad_old_logs.join("transcript_full.jsonl");
    std::fs::write(&bad_old_path, "{\"type\":\"PLANNER_RESPONSE\", corrupted\n").unwrap();
    // 坏文件 mtime 设为 2 天前（在 7d 窗口内、早于 5h 窗口起点）
    let two_days_ago = now - 2 * 24 * 3600 * 1000;
    std::fs::OpenOptions::new()
        .write(true)
        .open(&bad_old_path)
        .unwrap()
        .set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_millis(two_days_ago))
        .unwrap();
    let seven_end = end_ms + 3 * 24 * 3600 * 1000;
    let specs_both = vec![
        ActiveWindowSpec {
            group_id: "gemini".into(),
            window_key: "fiveHour".into(),
            start_ms: end_ms - 5 * 3600 * 1000,
            end_ms,
        },
        ActiveWindowSpec {
            group_id: "gemini".into(),
            window_key: "sevenDay".into(),
            start_ms: seven_end - 7 * 24 * 3600 * 1000,
            end_ms: seven_end,
        },
    ];
    // 在 cli_path 追加一条 DONE CHECKPOINT（200 input + 50 output = 250）
    let mut appended = std::fs::OpenOptions::new()
        .append(true)
        .open(&cli_path)
        .unwrap();
    use std::io::Write as _;
    writeln!(
        appended,
        r#"{{"type":"CHECKPOINT","step_index":5,"status":"DONE","created_at":"2026-11-26T14:08:00Z","model":"models/gemini-4-neon","input_tokens":200,"cache_read_tokens":0,"output_tokens":50}}"#
    )
    .unwrap();
    drop(appended);
    std::fs::OpenOptions::new()
        .write(true)
        .open(&cli_path)
        .unwrap()
        .set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_millis(now))
        .unwrap();
    let scanned_both = scan_local_transcript_windows(&gemini, &specs_both, &prices, now);
    assert_eq!(
        scanned_both["gemini:fiveHour"]["usedTokens"],
        3100 + 550 + 250,
        "2 天前的旧坏文件不得毒化今日 5h 窗口，且 DONE CHECKPOINT 应纳入统计"
    );
    assert!(
        scanned_both["gemini:sevenDay"].is_null(),
        "包含 2 天前坏文件的 7d 窗口仍必须诚实返回未知"
    );
}

#[tokio::test]
async fn agy_006_changed_reason_persists_and_legacy_single_wsl_profile_heals_without_weakening_isolation()
 {
    let now = now_ms();
    let legacy_changed_at = now.saturating_sub(2 * 24 * 3600 * 1000);
    let five_reset =
        chrono::DateTime::<chrono::Utc>::from_timestamp_millis((now + 2 * 3600 * 1000) as i64)
            .unwrap()
            .to_rfc3339();
    let seven_reset =
        chrono::DateTime::<chrono::Utc>::from_timestamp_millis((now + 4 * 24 * 3600 * 1000) as i64)
            .unwrap()
            .to_rfc3339();
    let usage = json!({
        "groups": [{
            "id": "gemini",
            "fiveHour": {"usedPercentage": 10.0, "resetsAt": five_reset},
            "sevenDay": {"usedPercentage": 25.0, "resetsAt": seven_reset}
        }]
    });

    // 1. 存量旧库唯一 WSL 活跃档案（desktop=null、无 changedReason、changedAt>0）：冷启动加载时自动归零并持久化。
    let legacy_dir = tempfile::tempdir().unwrap();
    let wsl_cfg = EnvConfig {
        distribution: "claude-us".into(),
        user: "junes".into(),
        executable: "/home/junes/.local/bin/agy".into(),
    };
    let scope_only = format!("agy:{}:email:only@example.test", wsl_cfg.instance_id());
    crate::account_profile::upsert_active_account(
        legacy_dir.path(),
        crate::account_profile::AccountProfileRecord {
            profile_id: crate::account_profile::account_profile_id(
                &wsl_cfg.instance_id(),
                &scope_only,
            ),
            backend: "antigravity".to_owned(),
            instance_id: wsl_cfg.instance_id(),
            account_scope: scope_only,
            email: Some("only@example.test".to_owned()),
            plan: Some("Ultra".to_owned()),
            subscription_type: Some("Google AI Ultra".to_owned()),
            status: "active".to_owned(),
            observed_at: legacy_changed_at,
            rpc_verified_at: legacy_changed_at,
            last_used_at: legacy_changed_at,
            metadata: json!({
                "config": wsl_cfg,
                "desktop": null,
                "scope": "legacy-wsl-scope-1",
                "nativeAt": legacy_changed_at,
                "tier": "Google AI Ultra",
                "tierAt": legacy_changed_at,
                "changedAt": legacy_changed_at
            }),
        },
    )
    .unwrap();
    let legacy_service = Antigravity::open_for_test(legacy_dir.path()).unwrap();
    let healed = legacy_service.quota_identity(&wsl_cfg).await;
    assert_eq!(healed.email.as_deref(), Some("only@example.test"));
    assert_eq!(
        healed.changed_at, 0,
        "旧版单账号 WSL 档案首次发现邮箱误写的 changedAt 须保守自愈归零"
    );
    assert!(healed.changed_reason.is_none());
    assert_eq!(
        local_windows(&usage, healed.changed_at).len(),
        2,
        "自愈后早于旧 changedAt 开始的 7d 窗口须恢复可统计"
    );
    let persisted_healed =
        crate::account_profile::read_active_account(legacy_dir.path(), &wsl_cfg.instance_id())
            .unwrap()
            .unwrap();
    assert_eq!(persisted_healed.metadata["changedAt"].as_u64(), Some(0));

    // 2. 真实换号与显式登出必须写入结构化 changedReason，且重启加载后不得被误清。
    let switched = legacy_service
        .update_quota_identity(
            &wsl_cfg,
            Some((
                healed.scope.as_str(),
                Some("second@example.test".into()),
                Some("Google AI Ultra"),
                false,
            )),
        )
        .await;
    assert!(switched.changed_at > 0);
    assert_eq!(
        switched.changed_reason,
        Some(super::super::quota_identity::ChangedReason::Switch)
    );
    let persisted_switched =
        crate::account_profile::read_active_account(legacy_dir.path(), &wsl_cfg.instance_id())
            .unwrap()
            .unwrap();
    assert_eq!(
        persisted_switched.metadata["changedReason"].as_str(),
        Some("switch")
    );

    let logged_out = legacy_service
        .update_quota_identity(&wsl_cfg, Some((switched.scope.as_str(), None, None, true)))
        .await;
    assert!(logged_out.signed_out);
    assert_eq!(
        logged_out.changed_reason,
        Some(super::super::quota_identity::ChangedReason::Logout)
    );
    let relogin_same = legacy_service
        .update_quota_identity(
            &wsl_cfg,
            Some((
                logged_out.scope.as_str(),
                Some("second@example.test".into()),
                Some("Google AI Ultra"),
                false,
            )),
        )
        .await;
    assert!(!relogin_same.signed_out);
    assert_eq!(relogin_same.scope, switched.scope);
    assert_eq!(relogin_same.changed_at, switched.changed_at);
    assert_eq!(
        relogin_same.changed_reason,
        Some(super::super::quota_identity::ChangedReason::Switch)
    );
    let logged_out_2 = legacy_service
        .update_quota_identity(
            &wsl_cfg,
            Some((relogin_same.scope.as_str(), None, None, true)),
        )
        .await;
    assert!(logged_out_2.signed_out);
    let relogin_diff = legacy_service
        .update_quota_identity(
            &wsl_cfg,
            Some((
                logged_out_2.scope.as_str(),
                Some("third@example.test".into()),
                Some("Google AI Ultra"),
                false,
            )),
        )
        .await;
    assert!(!relogin_diff.signed_out);
    assert!(relogin_diff.changed_at >= logged_out_2.changed_at);
    assert_eq!(
        relogin_diff.changed_reason,
        Some(super::super::quota_identity::ChangedReason::Logout)
    );
    legacy_service.release().await;

    // 3. 存量旧库若同实例已有多个历史账号档案（曾换号），即使无 changedReason 也绝不能清空 changedAt。
    let multi_dir = tempfile::tempdir().unwrap();
    let scope_old = format!("agy:{}:email:old@example.test", wsl_cfg.instance_id());
    let scope_new = format!("agy:{}:email:new@example.test", wsl_cfg.instance_id());
    crate::account_profile::upsert_active_account(
        multi_dir.path(),
        crate::account_profile::AccountProfileRecord {
            profile_id: crate::account_profile::account_profile_id(
                &wsl_cfg.instance_id(),
                &scope_old,
            ),
            backend: "antigravity".to_owned(),
            instance_id: wsl_cfg.instance_id(),
            account_scope: scope_old,
            email: Some("old@example.test".to_owned()),
            plan: Some("Pro".to_owned()),
            subscription_type: Some("Google AI Pro".to_owned()),
            status: "active".to_owned(),
            observed_at: legacy_changed_at.saturating_sub(3600_000),
            rpc_verified_at: legacy_changed_at.saturating_sub(3600_000),
            last_used_at: legacy_changed_at.saturating_sub(3600_000),
            metadata: json!({
                "config": wsl_cfg,
                "desktop": null,
                "scope": "legacy-multi-1",
                "nativeAt": legacy_changed_at.saturating_sub(3600_000),
                "tier": "Google AI Pro",
                "tierAt": legacy_changed_at.saturating_sub(3600_000),
                "changedAt": 0
            }),
        },
    )
    .unwrap();
    crate::account_profile::upsert_active_account(
        multi_dir.path(),
        crate::account_profile::AccountProfileRecord {
            profile_id: crate::account_profile::account_profile_id(
                &wsl_cfg.instance_id(),
                &scope_new,
            ),
            backend: "antigravity".to_owned(),
            instance_id: wsl_cfg.instance_id(),
            account_scope: scope_new,
            email: Some("new@example.test".to_owned()),
            plan: Some("Ultra".to_owned()),
            subscription_type: Some("Google AI Ultra".to_owned()),
            status: "active".to_owned(),
            observed_at: legacy_changed_at,
            rpc_verified_at: legacy_changed_at,
            last_used_at: legacy_changed_at,
            metadata: json!({
                "config": wsl_cfg,
                "desktop": null,
                "scope": "legacy-multi-2",
                "nativeAt": legacy_changed_at,
                "tier": "Google AI Ultra",
                "tierAt": legacy_changed_at,
                "changedAt": legacy_changed_at
            }),
        },
    )
    .unwrap();
    let multi_service = Antigravity::open_for_test(multi_dir.path()).unwrap();
    let kept_multi = multi_service.quota_identity(&wsl_cfg).await;
    assert_eq!(
        kept_multi.changed_at, legacy_changed_at,
        "存在多账号历史档案时必须保留旧 changedAt，严禁削弱跨账号隔离"
    );
    multi_service.release().await;

    // 4. 即使仅有单一档案，只要携带显式 changedReason（如 logout），重启后绝不得归零。
    let logout_dir = tempfile::tempdir().unwrap();
    let scope_logout = format!("agy:{}:email:relogin@example.test", wsl_cfg.instance_id());
    crate::account_profile::upsert_active_account(
        logout_dir.path(),
        crate::account_profile::AccountProfileRecord {
            profile_id: crate::account_profile::account_profile_id(
                &wsl_cfg.instance_id(),
                &scope_logout,
            ),
            backend: "antigravity".to_owned(),
            instance_id: wsl_cfg.instance_id(),
            account_scope: scope_logout,
            email: Some("relogin@example.test".to_owned()),
            plan: Some("Ultra".to_owned()),
            subscription_type: Some("Google AI Ultra".to_owned()),
            status: "active".to_owned(),
            observed_at: legacy_changed_at,
            rpc_verified_at: legacy_changed_at,
            last_used_at: legacy_changed_at,
            metadata: json!({
                "config": wsl_cfg,
                "desktop": null,
                "scope": "single-logout-scope",
                "nativeAt": legacy_changed_at,
                "tier": "Google AI Ultra",
                "tierAt": legacy_changed_at,
                "changedAt": legacy_changed_at,
                "changedReason": "logout"
            }),
        },
    )
    .unwrap();
    let logout_service = Antigravity::open_for_test(logout_dir.path()).unwrap();
    let kept_logout = logout_service.quota_identity(&wsl_cfg).await;
    assert_eq!(
        kept_logout.changed_at, legacy_changed_at,
        "带显式 changedReason=logout 的单账号档案重启后必须保留 changedAt"
    );
    assert_eq!(
        kept_logout.changed_reason,
        Some(super::super::quota_identity::ChangedReason::Logout)
    );
    logout_service.release().await;

    // 5. 旧库 signed_out 且无 changedReason 的单账号档案，经无邮箱通道（native=None，如 ACP 等级或无 stderr 邮箱 usage 兜底）
    //    恢复登录再由 TUI 补齐原邮箱后，必须推进 changed_at 并写入 changedReason="logout"，重启后不得被误自愈归零。
    let legacy_signed_out_dir = tempfile::tempdir().unwrap();
    let scope_so = format!("agy:{}:email:only@example.test", wsl_cfg.instance_id());
    let old_logout_at = now.saturating_sub(24 * 3600 * 1000);
    crate::account_profile::upsert_active_account(
        legacy_signed_out_dir.path(),
        crate::account_profile::AccountProfileRecord {
            profile_id: crate::account_profile::account_profile_id(
                &wsl_cfg.instance_id(),
                &scope_so,
            ),
            backend: "antigravity".to_owned(),
            instance_id: wsl_cfg.instance_id(),
            account_scope: scope_so,
            email: None,
            plan: None,
            subscription_type: None,
            status: "signed_out".to_owned(),
            observed_at: old_logout_at,
            rpc_verified_at: 0,
            last_used_at: old_logout_at,
            metadata: json!({
                "config": wsl_cfg,
                "desktop": null,
                "scope": "legacy-so-scope",
                "nativeAt": 0,
                "tier": null,
                "tierAt": 0,
                "changedAt": old_logout_at
            }),
        },
    )
    .unwrap();
    crate::account_profile::mark_active_account_signed_out(
        legacy_signed_out_dir.path(),
        &wsl_cfg.instance_id(),
        "antigravity",
        json!({
            "config": wsl_cfg,
            "desktop": null,
            "scope": "legacy-so-scope",
            "nativeAt": 0,
            "tier": null,
            "tierAt": 0,
            "changedAt": old_logout_at
        }),
    )
    .unwrap();
    let so_service = Antigravity::open_for_test(legacy_signed_out_dir.path()).unwrap();
    let so_loaded = so_service.quota_identity(&wsl_cfg).await;
    assert!(so_loaded.signed_out);
    assert_eq!(so_loaded.changed_at, old_logout_at);
    let before_relogin = now_ms();
    let so_recovered = so_service
        .update_quota_identity(
            &wsl_cfg,
            Some((
                so_loaded.scope.as_str(),
                None,
                Some("Google AI Ultra"),
                false,
            )),
        )
        .await;
    assert!(!so_recovered.signed_out);
    assert!(
        so_recovered.changed_at >= before_relogin && so_recovered.changed_at > old_logout_at,
        "无邮箱通道退出 signed_out 时须将 changed_at 推进至重登时刻"
    );
    assert_eq!(
        so_recovered.changed_reason,
        Some(super::super::quota_identity::ChangedReason::Logout)
    );
    let so_confirmed = so_service
        .update_quota_identity(
            &wsl_cfg,
            Some((
                so_recovered.scope.as_str(),
                Some("only@example.test".into()),
                None,
                false,
            )),
        )
        .await;
    assert_eq!(so_confirmed.email.as_deref(), Some("only@example.test"));
    assert_eq!(so_confirmed.tier(), Some("Google AI Ultra"));
    assert_eq!(
        so_confirmed.changed_reason,
        Some(super::super::quota_identity::ChangedReason::Logout)
    );
    so_service.release().await;

    let so_restarted = Antigravity::open_for_test(legacy_signed_out_dir.path()).unwrap();
    let so_after_restart = so_restarted.quota_identity(&wsl_cfg).await;
    assert_eq!(
        so_after_restart.changed_at, so_confirmed.changed_at,
        "带 Logout 原因的重登档案重启后绝不得被存量自愈误清"
    );
    assert_eq!(
        so_after_restart.changed_reason,
        Some(super::super::quota_identity::ChangedReason::Logout)
    );
    so_restarted.release().await;
}

#[tokio::test]
async fn agy_006_refreshing_skips_stale_local_scan_and_new_snapshot_invalidates_local_cache() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let gemini = root.join("gemini-root");
    let conv_id = "0ca20056-4ad5-4157-b61e-f47ca84d9cd4";
    let logs_dir = gemini
        .join("antigravity-cli/brain")
        .join(conv_id)
        .join(".system_generated/logs");
    std::fs::create_dir_all(&logs_dir).unwrap();
    let transcript = logs_dir.join("transcript_full.jsonl");

    let cfg = EnvConfig {
        distribution: "claude-us".into(),
        user: "junes".into(),
        executable: "/home/junes/.local/bin/agy".into(),
    };
    let service = Antigravity::open_for_test(root).unwrap();
    *service.test_gemini_root.lock().unwrap() = Some(gemini.clone());
    let initial = service.quota_identity(&cfg).await;
    let owner = service
        .update_quota_identity(
            &cfg,
            Some((
                initial.scope.as_str(),
                Some("wsl@example.test".into()),
                Some("Google AI Ultra"),
                false,
            )),
        )
        .await;
    assert_eq!(owner.changed_at, 0);

    let now = now_ms();
    let step_ts =
        chrono::DateTime::<chrono::Utc>::from_timestamp_millis((now.saturating_sub(60_000)) as i64)
            .unwrap()
            .to_rfc3339();
    let five_reset =
        chrono::DateTime::<chrono::Utc>::from_timestamp_millis((now + 4 * 3600 * 1000) as i64)
            .unwrap()
            .to_rfc3339();
    let seven_reset =
        chrono::DateTime::<chrono::Utc>::from_timestamp_millis((now + 6 * 24 * 3600 * 1000) as i64)
            .unwrap()
            .to_rfc3339();
    std::fs::write(
        &transcript,
        format!(
            r#"{{"type":"PLANNER_RESPONSE","step_index":1,"status":"DONE","created_at":"{step_ts}","model":"gemini-4-neon-xhigh","input_tokens":49000,"cache_read_tokens":0,"output_tokens":1000}}"#
        ) + "\n",
    )
    .unwrap();

    let binding = crate::quota_snapshot::binding("antigravity", &cfg);
    let instance = cfg.instance_id();

    // 1. 后台官方刷新在途（持锁模拟 refreshing=true）且现有快照为陈旧百分比 0.05%：
    //    展开弹层（include_local=true）不得用新转录 50,000 去除以旧 0.05% 污染 lastForecast，也不得写本地 60s 缓存。
    let stale_obs = now.saturating_sub(180_000);
    let stale_usage = json!({
        "source": "antigravity-native-usage",
        "observedAtMs": stale_obs,
        "hostLocal": false,
        "groups": [{
            "id": "gemini",
            "fiveHour": {"usedPercentage": 0.05, "resetsAt": five_reset},
            "sevenDay": {"usedPercentage": 0.50, "resetsAt": seven_reset}
        }]
    });
    service
        .quota_snapshots
        .publish(&binding, &owner.scope, &stale_usage, false);
    let usage_lock = service.lock(&format!("quota-usage:{instance}")).await;
    let held = usage_lock.clone().lock_owned().await;
    let during_refresh = service
        .subscription_usage(cfg.clone(), true, true, false)
        .await
        .unwrap();
    assert_eq!(during_refresh["refreshing"], true);
    assert!(
        during_refresh["usage"]["groups"][0]["fiveHour"]["metrics"].is_null(),
        "refreshing=true 时不得拿最新转录去配对陈旧百分比"
    );
    assert!(
        during_refresh["usage"]["groups"][0]["fiveHour"]["lastForecast"].is_null(),
        "refreshing=true 时不得生成基于旧百分比的失真 lastForecast"
    );
    assert!(
        service
            .local_quota_cache
            .lock()
            .await
            .get(&instance)
            .is_none()
    );

    // 2. 后台刷新发布新官方快照（1.0%），释放锁后前端 5 秒复查带 include_local=true：
    //    立刻按最新 1.0% 配对 50,000 Token，得到准确预估 5,000,000。
    let fresh_obs_1 = now.saturating_sub(1_000);
    let fresh_usage_1 = json!({
        "source": "antigravity-native-usage",
        "observedAtMs": fresh_obs_1,
        "hostLocal": false,
        "groups": [{
            "id": "gemini",
            "fiveHour": {"usedPercentage": 1.0, "resetsAt": five_reset},
            "sevenDay": {"usedPercentage": 1.5, "resetsAt": seven_reset}
        }]
    });
    service
        .quota_snapshots
        .publish(&binding, &owner.scope, &fresh_usage_1, false);
    service.quota_usage_cache.lock().await.insert(
        instance.clone(),
        CachedQuotaUsage {
            config: cfg.clone(),
            scope: owner.scope.clone(),
            checked: Some(Instant::now()),
            retained: Some(fresh_usage_1),
            failure: Value::Null,
            tier_probe: None,
            cli_usage_unsupported: false,
            cli_login_status_unsupported: false,
        },
    );
    drop(held);

    let synced_1 = service
        .subscription_usage(cfg.clone(), true, true, false)
        .await
        .unwrap();
    assert_eq!(synced_1["refreshing"], false);
    assert_eq!(
        synced_1["usage"]["groups"][0]["fiveHour"]["metrics"]["usedTokens"],
        50_000
    );
    assert_eq!(
        synced_1["usage"]["groups"][0]["fiveHour"]["metrics"]["tokensUsedPercentage"],
        1.0
    );
    let forecast_1 = synced_1["usage"]["groups"][0]["fiveHour"]["lastForecast"]["tokens"]
        .as_f64()
        .unwrap();
    assert!(
        (forecast_1 - 5_000_000.0).abs() < 1.0,
        "刷新后预估应基于新 1.0% 计算为 5,000,000，实际 {forecast_1}"
    );

    // 3. 60 秒内官方快照再次推进（相同 resetsAt、observedAtMs 增大且比例升至 2.0%）并新增 50,000 Token：
    //    必须自动失效本地缓存立刻重算，不再被旧 60 秒本地缓存锁死。
    tokio::time::sleep(Duration::from_millis(10)).await;
    use std::io::Write as _;
    let mut f = std::fs::OpenOptions::new()
        .append(true)
        .open(&transcript)
        .unwrap();
    writeln!(
        f,
        r#"{{"type":"PLANNER_RESPONSE","step_index":2,"status":"DONE","created_at":"{step_ts}","model":"gemini-4-neon-xhigh","input_tokens":49000,"cache_read_tokens":0,"output_tokens":1000}}"#
    )
    .unwrap();
    drop(f);

    let fresh_obs_2 = now_ms();
    assert!(fresh_obs_2 > fresh_obs_1);
    let fresh_usage_2 = json!({
        "source": "antigravity-native-usage",
        "observedAtMs": fresh_obs_2,
        "hostLocal": false,
        "groups": [{
            "id": "gemini",
            "fiveHour": {"usedPercentage": 2.0, "resetsAt": five_reset},
            "sevenDay": {"usedPercentage": 2.5, "resetsAt": seven_reset}
        }]
    });
    service
        .quota_snapshots
        .publish(&binding, &owner.scope, &fresh_usage_2, false);
    service.quota_usage_cache.lock().await.insert(
        instance.clone(),
        CachedQuotaUsage {
            config: cfg.clone(),
            scope: owner.scope.clone(),
            checked: Some(Instant::now()),
            retained: Some(fresh_usage_2),
            failure: Value::Null,
            tier_probe: None,
            cli_usage_unsupported: false,
            cli_login_status_unsupported: false,
        },
    );
    let synced_2 = service
        .subscription_usage(cfg.clone(), true, true, false)
        .await
        .unwrap();
    assert_eq!(
        synced_2["usage"]["groups"][0]["fiveHour"]["metrics"]["usedTokens"], 100_000,
        "新官方快照发布后即使在 60 秒内也须立刻重扫最新转录"
    );
    assert_eq!(
        synced_2["usage"]["groups"][0]["fiveHour"]["metrics"]["tokensUsedPercentage"],
        2.0
    );

    service.release().await;
}

#[tokio::test]
async fn agy_006_local_scan_transient_failure_uses_short_backoff_instead_of_60s() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let gemini = root.join("wsl-gemini-transient");
    let cfg = EnvConfig {
        distribution: "claude-us".into(),
        user: "junes".into(),
        executable: "/home/junes/.local/bin/agy".into(),
    };
    let service = Antigravity::open_for_test(root).unwrap();
    *service.test_gemini_root.lock().unwrap() = Some(gemini.clone());
    let initial = service.quota_identity(&cfg).await;
    let owner = service
        .update_quota_identity(
            &cfg,
            Some((
                initial.scope.as_str(),
                Some("wsl@example.test".into()),
                Some("Google AI Ultra"),
                false,
            )),
        )
        .await;
    let now = now_ms();
    let five_reset =
        chrono::DateTime::<chrono::Utc>::from_timestamp_millis((now + 4 * 3600 * 1000) as i64)
            .unwrap()
            .to_rfc3339();
    let usage = json!({
        "source": "antigravity-native-usage",
        "observedAtMs": now,
        "hostLocal": false,
        "groups": [{
            "id": "gemini",
            "fiveHour": {"usedPercentage": 5.0, "resetsAt": five_reset},
            "sevenDay": {"usedPercentage": 5.0, "resetsAt": null}
        }]
    });
    let binding = crate::quota_snapshot::binding("antigravity", &cfg);
    let instance = cfg.instance_id();
    service
        .quota_snapshots
        .publish(&binding, &owner.scope, &usage, false);
    service.quota_usage_cache.lock().await.insert(
        instance.clone(),
        CachedQuotaUsage {
            config: cfg.clone(),
            scope: owner.scope.clone(),
            checked: Some(Instant::now()),
            retained: Some(usage.clone()),
            failure: Value::Null,
            tier_probe: None,
            cli_usage_unsupported: false,
            cli_login_status_unsupported: false,
        },
    );

    // 1. 首次通过真实 subscription_usage 展开（includeLocal=true、manualRefresh=false）时目录尚未就绪：
    //    官方查询仍成功（cacheStatus.error=null），但 retryAfterMs 收敛为 <=15s（本地失败自动复查），而非 60s。
    let first_resp = service
        .subscription_usage(cfg.clone(), true, true, false)
        .await
        .unwrap();
    assert_eq!(first_resp["refreshing"], false);
    assert!(first_resp["cacheStatus"]["error"].is_null());
    let retry_ms = first_resp["cacheStatus"]["retryAfterMs"]
        .as_u64()
        .expect("本地扫盘瞬时失败时须回传 <=15s 的 retryAfterMs 驱动弹层自动复查");
    assert!(
        retry_ms > 0 && retry_ms <= FAILURE_RETRY.as_millis() as u64,
        "retryAfterMs 应控制在 15 秒失败退避内，实际 {retry_ms}"
    );
    {
        let cache = service.local_quota_cache.lock().await;
        let entry = cache.get(&instance).expect("失败后应写入短退避缓存");
        assert!(!entry.succeeded);
        assert_eq!(local_quota_cache_cooldown(entry), MANUAL_FAILURE_RETRY);
    }

    // 2. 构造合法目录与转录：5 秒防抖期内重开弹层仍命中失败缓存；超过 5 秒后无需 manualRefresh=true 即立即恢复。
    let logs_dir = gemini
        .join("antigravity-cli/brain/0ca20056-4ad5-4157-b61e-f47ca84d9cd4/.system_generated/logs");
    std::fs::create_dir_all(&logs_dir).unwrap();
    let step_ts =
        chrono::DateTime::<chrono::Utc>::from_timestamp_millis((now.saturating_sub(30_000)) as i64)
            .unwrap()
            .to_rfc3339();
    std::fs::write(
        logs_dir.join("transcript_full.jsonl"),
        format!(
            r#"{{"type":"PLANNER_RESPONSE","step_index":1,"status":"DONE","created_at":"{step_ts}","model":"gemini-4-neon-xhigh","input_tokens":12000,"cache_read_tokens":0,"output_tokens":345}}"#
        ) + "\n",
    )
    .unwrap();
    let within_debounce = service
        .subscription_usage(cfg.clone(), true, true, false)
        .await
        .unwrap();
    assert!(
        within_debounce["usage"]["groups"][0]["fiveHour"]["metrics"].is_null(),
        "5 秒防抖期内不得重复扫盘"
    );

    {
        let mut cache = service.local_quota_cache.lock().await;
        let entry = cache.get_mut(&instance).unwrap();
        entry.checked = Instant::now() - MANUAL_FAILURE_RETRY - Duration::from_secs(1);
    }
    let recovered = service
        .subscription_usage(cfg.clone(), true, true, false)
        .await
        .unwrap();
    assert_eq!(
        recovered["usage"]["groups"][0]["fiveHour"]["metrics"]["usedTokens"], 12_345,
        "超过 5 秒后用户再次展开弹层（真实前端不带 manualRefresh）须立即恢复扫描，无需苦等 60 秒"
    );
    assert!(
        service
            .local_quota_cache
            .lock()
            .await
            .get(&instance)
            .unwrap()
            .succeeded
    );
    service.release().await;
}

#[test]
fn redact_stderr_tokens_hides_embedded_urls_json_and_quoted_credentials() {
    let url_err = r#"Post "https://generativelanguage.googleapis.com/v1/models?key=AIzaSyD12345Secret": dial tcp timeout"#;
    let redacted_url = redact_stderr_tokens(url_err);
    assert!(
        !redacted_url.contains("AIzaSyD12345Secret"),
        "{redacted_url}"
    );
    assert!(redacted_url.contains("dial tcp timeout"), "{redacted_url}");

    let quoted_bearer = r#"Authorization: "Bearer super_secret_token""#;
    let redacted_bearer = redact_stderr_tokens(quoted_bearer);
    assert!(
        !redacted_bearer.contains("super_secret_token"),
        "{redacted_bearer}"
    );
    assert!(
        redacted_bearer.contains("Bearer [REDACTED]"),
        "{redacted_bearer}"
    );

    let json_tokens =
        r#"{"access_token":"ya29.a0SecretAccess","refresh_token":"1//0gSecretRefresh"}"#;
    let redacted_json = redact_stderr_tokens(json_tokens);
    assert!(!redacted_json.contains("ya29."), "{redacted_json}");
    assert!(
        !redacted_json.contains("1//0gSecretRefresh"),
        "{redacted_json}"
    );

    let spaced_json = r#""access_token": "opaque_secret_val" status=503"#;
    let redacted_spaced = redact_stderr_tokens(spaced_json);
    assert!(
        !redacted_spaced.contains("opaque_secret_val"),
        "{redacted_spaced}"
    );
    assert!(redacted_spaced.contains("status=503"), "{redacted_spaced}");

    // 覆盖 `=` 分隔后置值、无空格 authorization、Go http.Header 粘连方案与 Basic/OAuth/SAPISIDHASH 等全部认证方案。
    for (raw, leak) in [
        ("access_token= opaque_eq_secret done", "opaque_eq_secret"),
        ("api_key= secret_after_eq ok", "secret_after_eq"),
        ("authorization= secret_auth_eq ok", "secret_auth_eq"),
        (
            r#"{"authorization":"inline_auth_secret"}"#,
            "inline_auth_secret",
        ),
        (
            r#"{"authorization":"Basic dXNlcjpwYXNzMTIz"}"#,
            "dXNlcjpwYXNzMTIz",
        ),
        (
            r#"Authorization="OAuth oauth_quoted_tok""#,
            "oauth_quoted_tok",
        ),
        (
            "Authorization:[Bearer eyJhbGciOiJIUzI1NiJ9.payload]",
            "eyJhbGciOiJIUzI1NiJ9",
        ),
        ("Authorization:[Basic dXNlcjpwYXNzMTIz]", "dXNlcjpwYXNzMTIz"),
        ("Authorization:[OAuth oauth_secret_999]", "oauth_secret_999"),
        (
            "Authorization:[SAPISIDHASH 1700000000_abcdef]",
            "1700000000_abcdef",
        ),
        (
            "Authorization: Basic dXNlcjpwYXNzMTIz timeout",
            "dXNlcjpwYXNzMTIz",
        ),
        (
            "Authorization: OAuth oauth_secret_999 failed",
            "oauth_secret_999",
        ),
        (
            r#"Authorization: Bearer "quoted_second_secret""#,
            "quoted_second_secret",
        ),
        (
            r#"Authorization: Basic "quoted_basic_secret""#,
            "quoted_basic_secret",
        ),
        (
            r#"\"access_token\":\"escaped_json_secret\""#,
            "escaped_json_secret",
        ),
        (
            r#"\"authorization\":\"Basic escaped_basic_secret\""#,
            "escaped_basic_secret",
        ),
        (
            r#"Bearer \"escaped_bearer_secret\""#,
            "escaped_bearer_secret",
        ),
        (r#"access_token=\"escaped_eq_secret\""#, "escaped_eq_secret"),
        (
            r#"{"token": "json_bare_token_secret"}"#,
            "json_bare_token_secret",
        ),
        // 多字节 UTF-8 字符落在第 6 字节边界时绝不能 panic 且须完整脱敏。
        (r#"authorization="a中文b""#, "中文"),
        (r#"{"token":"1中文啊"}"#, "中文啊"),
        ("Authorization:[1234中x]", "1234中x"),
    ] {
        let redacted = redact_stderr_tokens(raw);
        assert!(!redacted.contains(leak), "凭据 `{leak}` 泄漏：{redacted}");
    }

    let benign = "HTTP 503 upstream overloaded; basic digest invalid key: missing monkey=1";
    assert_eq!(redact_stderr_tokens(benign), benign);
}

#[test]
fn cli_usage_edge_cases_detect_exit0_auth_and_error_json() {
    // 退出码 0 但 stdout 非 JSON 且 stderr 声明未登录时，必须直接识别为 401。
    assert!(is_cli_usage_unauthenticated(
        None,
        "Error: not logged into antigravity",
        true
    ));
    assert!(!is_cli_usage_unauthenticated(
        Some(&json!({"status": "SUCCESS"})),
        "warning: unauthenticated cache ignored",
        true
    ));
    // 已完成 OAuth 认证（含合法 thread_id 字段，确认 authenticated_email 实际命中）后偶发 503/断网退出，
    // 即使认证行前出现非 glog 未登录文本，也不得误判 401；若认证行后才出现真实未登录则必须判 401。
    let auth_ok_line = "I1204 12:52:40.000000 12345 server_oauth.go:226] OAuth: authenticated successfully as user@example.test";
    assert_eq!(
        crate::antigravity::quota_identity::authenticated_email(auth_ok_line).as_deref(),
        Some("user@example.test")
    );
    let boot_then_503_stderr = format!(
        "Error: You are not logged into Antigravity.\n{auth_ok_line}\nE1204 12:52:41 rpc error: code = Unavailable desc = upstream 503\n"
    );
    assert!(
        !is_cli_usage_unauthenticated(
            Some(&json!({"status": "ERROR", "error": {"code": 503, "message": "unavailable"}})),
            &boot_then_503_stderr,
            false,
        ),
        "结构化 503 错误 JSON 与已完成认证后的偶发断网不得误判 401"
    );
    assert!(
        !is_cli_usage_unauthenticated(None, &boot_then_503_stderr, false),
        "OAuth 成功认证行之后的非 401 错误不得因认证前文本误判 401"
    );
    assert!(
        is_cli_usage_unauthenticated(
            None,
            &format!("{auth_ok_line}\nError: Unauthenticated token revoked\n"),
            false,
        ),
        "OAuth 成功认证行之后若又出现真实 Unauthenticated，必须判 401"
    );
    assert!(
        !is_cli_usage_unauthenticated(
            None,
            "W1204 12:52:39 error getting token source: You are not logged into Antigravity.\nE1204 12:52:40 dial tcp timeout\n",
            false,
        ),
        "纯启动前 glog token source 告警 + 网络超时不得误判 401"
    );
    // 统一错误提取器必须覆盖 message / command.error.* / 字符串 "401" / 小写 unauthenticated，
    // 且退出码 0 返回裸 `{"status":"ERROR"}` 配合 stderr 401 也不得被漏判。
    assert!(is_cli_usage_unauthenticated(
        Some(&json!({"status": "ERROR", "message": "You are not logged into Antigravity."})),
        "",
        false,
    ));
    assert!(is_cli_usage_unauthenticated(
        Some(
            &json!({"status": "ERROR", "command": {"error": {"code": "401", "status": "unauthenticated"}}})
        ),
        "",
        true,
    ));
    assert!(is_cli_usage_unauthenticated(
        Some(&json!({"status": "ERROR"})),
        "Error: You are not logged into Antigravity.\n",
        true,
    ));

    let err_doc = json!({
        "status": "ERROR",
        "error": { "message": "upstream failed with key=AIzaSySecret123" }
    });
    let detail = cli_usage_json_error_detail(&err_doc).expect("错误 JSON 必须返回诊断错误");
    assert!(detail.contains("ERROR"), "{detail}");
    assert!(
        !detail.contains("AIzaSySecret123"),
        "错误 JSON 详情同样必须脱敏：{detail}"
    );
    assert!(cli_usage_json_error_detail(&json!({"status": "SUCCESS"})).is_none());
}

#[test]
fn redact_stderr_tokens_handles_nested_go_percent_q_escaped_quotes() {
    let nested_cookie = r#"\"cookie\":\"sid=\\\"super_secret_cookie\\\"\""#;
    let out_cookie = redact_stderr_tokens(nested_cookie);
    assert!(
        !out_cookie.contains("super_secret_cookie"),
        "Go %q 嵌套转义引号内的 Cookie 绝不能漏脱敏：{out_cookie}"
    );
    let nested_auth = r#"\"authorization\":\"Basic \\\"user:secret_pass\\\"\""#;
    let out_auth = redact_stderr_tokens(nested_auth);
    assert!(
        !out_auth.contains("secret_pass") && !out_auth.contains("user:"),
        "Go %q 嵌套转义引号内的 Basic 凭据绝不能漏脱敏：{out_auth}"
    );
    let nested_secret = r#"\"client_secret\":\"pre\\\"secret_tail\" ok=true"#;
    let out_secret = redact_stderr_tokens(nested_secret);
    assert!(
        !out_secret.contains("secret_tail") && out_secret.contains("ok=true"),
        "Go %q 内层转义引号后半段须完整脱敏且不吞后续字段：{out_secret}"
    );
    // 含字面反斜杠结尾的 %q 字符串（5 个反斜杠 + 引号）须正确闭合且不吞后续文本。
    let trailing_bs = r#"\"token\":\"val\\\\\" after=ok"#;
    let out_bs = redact_stderr_tokens(trailing_bs);
    assert!(
        !out_bs.contains("val") && out_bs.contains("after=ok"),
        "5 反斜杠闭合的 %q 字符串须准确闭合：{out_bs}"
    );
}

#[tokio::test]
async fn observe_quota_identity_reports_scope_mismatch_after_concurrent_switch() {
    let tmp = tempfile::tempdir().unwrap();
    let service = Antigravity::open_for_test(tmp.path()).unwrap();
    let config = EnvConfig {
        executable: tmp.path().join("agy.exe").to_string_lossy().into_owned(),
        ..Default::default()
    };
    let initial = service.quota_identity(&config).await;
    // 进入无邮箱待定态（模拟登出或 WSL 尚未确认邮箱态）
    let pending = service
        .update_quota_identity(&config, Some((&initial.scope, None, None, true)))
        .await;
    let stale_scope = pending.scope.clone();
    // 模拟外部并发切号至新账号 B
    let (switched, matched_first) = service
        .observe_quota_identity(
            &config,
            Some((&stale_scope, Some("b@example.com".to_owned()), None, false)),
        )
        .await;
    assert!(matched_first);
    assert_eq!(switched.email.as_deref(), Some("b@example.com"));
    assert_ne!(switched.scope, stale_scope);
    // 随后旧探测持旧 stale_scope 带着同名 b@example.com 回写，必须原子返回 scope_matched == false，防止跨账号污染。
    let (after, matched_stale) = service
        .observe_quota_identity(
            &config,
            Some((
                &stale_scope,
                Some("b@example.com".to_owned()),
                Some("Google AI Ultra"),
                false,
            )),
        )
        .await;
    assert!(
        !matched_stale,
        "旧 scope 回写必须报告 scope_matched = false"
    );
    assert_eq!(after.scope, switched.scope);
    assert!(after.tier().is_none(), "被拒绝的旧观测不得写入新账号 tier");
}

#[tokio::test]
async fn read_pipe_bounded_drains_oversized_stream_without_deadlock() {
    let (mut writer, reader) = tokio::io::duplex(256);
    let payload = vec![b'x'; 128 * 1024];
    let writer_task = tokio::spawn(async move {
        use tokio::io::AsyncWriteExt;
        writer.write_all(&payload).await.unwrap();
        writer.shutdown().await.unwrap();
    });
    let (buf, overflow) = read_pipe_bounded(reader, 1024).await.unwrap();
    writer_task.await.unwrap();
    assert!(overflow);
    assert_eq!(buf.len(), 1024);
}

#[test]
fn please_sign_in_stderr_is_classified_as_unauthenticated() {
    let stderr = "Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\n";
    assert!(is_unauthenticated_message(stderr));
    assert!(is_cli_usage_unauthenticated(None, stderr, false));
    assert!(is_cli_usage_unauthenticated(
        Some(&json!({"status": "ERROR"})),
        stderr,
        false
    ));
}

#[tokio::test]
async fn login_watch_clears_auth_and_usage_cooldowns_and_debounces_tier_reprobe() {
    let tmp = tempfile::tempdir().unwrap();
    let service = Antigravity::open_for_test(tmp.path()).unwrap();
    let config = EnvConfig {
        executable: tmp.path().join("agy.exe").to_string_lossy().into_owned(),
        ..Default::default()
    };
    let inst = config.instance_id();
    service.auth_failure_cooldowns.lock().await.insert(
        inst.clone(),
        crate::antigravity::AuthFailureCooldown {
            at: Instant::now(),
            account_scope: "s1".to_owned(),
            error: "Authentication required".to_owned(),
        },
    );
    service.quota_usage_cache.lock().await.insert(
        inst.clone(),
        CachedQuotaUsage {
            config: config.clone(),
            scope: "s1".to_owned(),
            checked: Some(Instant::now()),
            retained: Some(json!({"groups": []})),
            failure: json!({"kind": "query_failed"}),
            tier_probe: Some(("s1".to_owned(), Instant::now())),
            cli_usage_unsupported: true,
            cli_login_status_unsupported: true,
        },
    );
    let token1 = service.begin_login_watch(&inst).await;
    assert!(service.is_in_login_watch(&inst));
    assert!(service.is_login_watch_token_active(&inst, token1));
    assert!(
        !service
            .auth_failure_cooldowns
            .lock()
            .await
            .contains_key(&inst)
    );
    {
        let cache = service.quota_usage_cache.lock().await;
        let entry = cache
            .get(&inst)
            .expect("清理冷却须保留 cli_usage_unsupported 与 retained");
        assert!(entry.cli_usage_unsupported);
        assert!(entry.retained.is_some());
        assert!(entry.failure.is_null());
        assert!(entry.tier_probe.is_none());
        assert!(
            entry.checked.is_none(),
            "清冷却必须将 checked 置为 None，绝不受 Windows 开机时长下溢影响"
        );
    }

    assert!(service.can_trigger_tier_change_reprobe(&inst));
    service.record_tier_change_reprobe_result(&inst, true);
    assert!(!service.can_trigger_tier_change_reprobe(&inst));

    let token2 = service.begin_login_watch(&inst).await;
    assert!(!service.is_login_watch_token_active(&inst, token1));
    assert!(service.is_login_watch_token_active(&inst, token2));
    service.clear_login_watch_if_token(&inst, token1);
    assert!(service.is_login_watch_token_active(&inst, token2));
    service.clear_login_watch_if_token(&inst, token2);
    assert!(!service.is_in_login_watch(&inst));
}

#[tokio::test]
async fn unattributed_login_recovery_rotates_scope_and_blocks_stale_prelogin_401() {
    let tmp = tempfile::tempdir().unwrap();
    let service = Antigravity::open_for_test(tmp.path()).unwrap();
    let config = EnvConfig {
        executable: tmp.path().join("agy.exe").to_string_lossy().into_owned(),
        ..Default::default()
    };
    let initial = service.quota_identity(&config).await;
    let signed_out = service
        .update_quota_identity(&config, Some((&initial.scope, None, None, true)))
        .await;
    assert!(signed_out.signed_out);
    let old_scope = signed_out.scope.clone();

    // 终端登录后 ACP 先以无邮箱 + tier 恢复登录态：必须轮转 scope。
    let recovered = service
        .update_quota_identity(
            &config,
            Some((&old_scope, None, Some("Google AI Pro"), false)),
        )
        .await;
    assert!(!recovered.signed_out);
    assert_eq!(recovered.tier(), Some("Google AI Pro"));
    assert_ne!(
        recovered.scope, old_scope,
        "无邮箱退出 signed_out 必须轮转 scope"
    );

    // 登录前在途的旧 401 携带 old_scope 回写：必须被原子拒绝，不得反向抹掉新登录态。
    let (after_stale_401, matched) = service
        .observe_quota_identity(&config, Some((&old_scope, None, None, true)))
        .await;
    assert!(!matched);
    assert!(!after_stale_401.signed_out);
    assert_eq!(after_stale_401.tier(), Some("Google AI Pro"));
}

#[tokio::test]
async fn cli_account_switch_back_restores_original_stored_scope() {
    let tmp = tempfile::tempdir().unwrap();
    let service = Antigravity::open_for_test(tmp.path()).unwrap();
    let config = EnvConfig {
        distribution: "wsl-cc-us".into(),
        user: "junes".into(),
        executable: "/home/junes/.local/bin/agy".into(),
    };
    let initial = service.quota_identity(&config).await;
    let a1 = service
        .update_quota_identity(
            &config,
            Some((
                &initial.scope,
                Some("a@example.com".into()),
                Some("Google AI Pro"),
                false,
            )),
        )
        .await;
    let b = service
        .update_quota_identity(
            &config,
            Some((
                &a1.scope,
                Some("b@example.com".into()),
                Some("Google AI Ultra"),
                false,
            )),
        )
        .await;
    assert_ne!(b.scope, a1.scope);
    let a2 = service
        .update_quota_identity(
            &config,
            Some((
                &b.scope,
                Some("a@example.com".into()),
                Some("Google AI Pro"),
                false,
            )),
        )
        .await;
    assert_eq!(
        a2.scope, a1.scope,
        "WSL/纯 CLI 切回历史账号 A 应恢复原 scope 保留历史额度绑定"
    );
}

#[tokio::test]
async fn unattributed_tier_change_does_not_pollute_existing_account_archive() {
    let tmp = tempfile::tempdir().unwrap();
    let service = Antigravity::open_for_test(tmp.path()).unwrap();
    let config = EnvConfig {
        executable: tmp.path().join("agy.exe").to_string_lossy().into_owned(),
        ..Default::default()
    };
    let initial = service.quota_identity(&config).await;
    let acct_a = service
        .update_quota_identity(
            &config,
            Some((
                &initial.scope,
                Some("a@example.com".to_owned()),
                Some("Google AI Pro"),
                false,
            )),
        )
        .await;
    assert_eq!(acct_a.email.as_deref(), Some("a@example.com"));
    assert_eq!(acct_a.tier(), Some("Google AI Pro"));

    // 模拟外部换号至 Ultra 后 ACP 返回无邮箱的新等级：绝不能篡改旧账号 A 的 Pro 档案。
    let outcome = service
        .observe_quota_identity_detailed(
            &config,
            Some((&acct_a.scope, None, Some("Google AI Ultra"), false)),
            true,
        )
        .await;
    assert!(outcome.scope_matched);
    assert!(outcome.tier_conflict_deferred);
    assert_eq!(outcome.account.email.as_deref(), Some("a@example.com"));
    assert_eq!(outcome.account.tier(), Some("Google AI Pro"));
}

#[tokio::test]
async fn email_stale_for_checks_five_minute_window_for_manual_quota_open() {
    let tmp = tempfile::tempdir().unwrap();
    let service = Antigravity::open_for_test(tmp.path()).unwrap();
    let config = EnvConfig {
        executable: tmp.path().join("agy.exe").to_string_lossy().into_owned(),
        ..Default::default()
    };
    let initial = service.quota_identity(&config).await;
    assert!(initial.email_stale_for(MANUAL_EMAIL_REVALIDATE_MS));

    let confirmed = service
        .update_quota_identity(
            &config,
            Some((
                &initial.scope,
                Some("user@example.com".to_owned()),
                Some("Google AI Pro"),
                false,
            )),
        )
        .await;
    assert!(!confirmed.email_stale_for(MANUAL_EMAIL_REVALIDATE_MS));
    assert!(confirmed.email_stale_for(0));
}

#[tokio::test]
async fn same_email_relogin_via_unattributed_recovery_and_restart_restores_scope_forecast_and_changed_at()
 {
    let dir = tempfile::tempdir().unwrap();
    let cfg = EnvConfig {
        distribution: "Ubuntu".into(),
        user: "tester".into(),
        executable: "/usr/local/bin/agy".into(),
    };
    let binding = crate::quota_snapshot::binding("antigravity", &cfg);
    let now = now_ms();
    let five_reset =
        chrono::DateTime::<chrono::Utc>::from_timestamp_millis((now + 4 * 3600 * 1000) as i64)
            .unwrap()
            .to_rfc3339();
    let seven_reset =
        chrono::DateTime::<chrono::Utc>::from_timestamp_millis((now + 6 * 24 * 3600 * 1000) as i64)
            .unwrap()
            .to_rfc3339();

    let service = Antigravity::open_for_test(dir.path()).unwrap();
    let init = service.quota_identity(&cfg).await;
    let alice = service
        .update_quota_identity(
            &cfg,
            Some((
                &init.scope,
                Some("alice@example.test".into()),
                Some("Google AI Ultra"),
                false,
            )),
        )
        .await;
    assert_eq!(alice.changed_at, 0);
    let snap = json!({
        "source": "antigravity-native-usage",
        "observedAtMs": now,
        "hostLocal": false,
        "groups": [{
            "id": "gemini",
            "fiveHour": {
                "usedPercentage": 10.0,
                "resetsAt": five_reset,
                "lastForecast": {
                    "source": "antigravity-local-journal",
                    "tokens": 50_000_000.0,
                    "costUsd": 120.0,
                    "observedAtMs": now
                }
            },
            "sevenDay": {"usedPercentage": 2.0, "resetsAt": seven_reset}
        }]
    });
    service
        .quota_snapshots
        .publish(&binding, &alice.scope, &snap, false);

    // 显式登出后对外清空快照，但保留 SQLite 原 scope 快照与 signedOutOrigin 锚点（跨重启持久）。
    let logged_out = service
        .update_quota_identity(&cfg, Some((&alice.scope, None, None, true)))
        .await;
    assert!(logged_out.signed_out);
    assert!(
        service
            .quota_snapshots
            .get(&binding, &logged_out.scope)
            .is_null()
    );
    service.release().await;

    let restarted = Antigravity::open_for_test(dir.path()).unwrap();
    let loaded = restarted.quota_identity(&cfg).await;
    assert!(loaded.signed_out);

    // 经无邮箱 ACP 恢复登录：先轮转临时 scope 并保守推进 changed_at，防止未知身份期混算。
    let pending = restarted
        .update_quota_identity(
            &cfg,
            Some((&loaded.scope, None, Some("Google AI Ultra"), false)),
        )
        .await;
    assert!(!pending.signed_out);
    assert!(pending.email.is_none());
    assert_ne!(pending.scope, loaded.scope);
    assert_ne!(pending.scope, alice.scope);
    assert!(pending.changed_at > 0);

    // 随后 TUI 确认仍是同一邮箱 alice@example.test：恢复原 scope、changed_at、lastForecast 与已获取的 tier。
    let restored = restarted
        .update_quota_identity(
            &cfg,
            Some((
                &pending.scope,
                Some("alice@example.test".into()),
                None,
                false,
            )),
        )
        .await;
    assert_eq!(restored.scope, alice.scope);
    assert_eq!(restored.changed_at, 0);
    assert_eq!(restored.changed_reason, None);
    assert_eq!(restored.tier(), Some("Google AI Ultra"));
    let restored_snap = restarted.quota_snapshots.get(&binding, &restored.scope);
    assert_eq!(
        restored_snap["groups"][0]["fiveHour"]["lastForecast"]["tokens"],
        50_000_000.0
    );
    restarted.release().await;
}

#[tokio::test]
async fn fresh_official_snapshot_with_force_tui_email_allows_immediate_local_scan() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let gemini = root.join("gemini-root");
    let conv_id = "1ca20056-4ad5-4157-b61e-f47ca84d9cd4";
    let logs = gemini
        .join("antigravity-cli/brain")
        .join(conv_id)
        .join(".system_generated/logs");
    std::fs::create_dir_all(&logs).unwrap();
    let now = now_ms();
    let step_ts =
        chrono::DateTime::<chrono::Utc>::from_timestamp_millis((now.saturating_sub(60_000)) as i64)
            .unwrap()
            .to_rfc3339();
    let five_reset =
        chrono::DateTime::<chrono::Utc>::from_timestamp_millis((now + 4 * 3600 * 1000) as i64)
            .unwrap()
            .to_rfc3339();
    let seven_reset =
        chrono::DateTime::<chrono::Utc>::from_timestamp_millis((now + 6 * 24 * 3600 * 1000) as i64)
            .unwrap()
            .to_rfc3339();
    std::fs::write(
        logs.join("transcript_full.jsonl"),
        format!(
            "{}\n",
            json!({
                "type": "PLANNER_RESPONSE",
                "step_index": 1,
                "status": "DONE",
                "created_at": step_ts,
                "model": "gemini-4-neon-high",
                "input_tokens": 90000,
                "cache_read_tokens": 0,
                "output_tokens": 10000
            })
        ),
    )
    .unwrap();

    let cfg = EnvConfig {
        distribution: "claude-us".into(),
        user: "junes".into(),
        executable: "/home/junes/.local/bin/agy".into(),
    };
    let service = Antigravity::open_for_test(root).unwrap();
    *service.test_gemini_root.lock().unwrap() = Some(gemini);
    let instance = cfg.instance_id();
    let binding = crate::quota_snapshot::binding("antigravity", &cfg);

    let init = service.quota_identity(&cfg).await;
    let owner = service
        .update_quota_identity(
            &cfg,
            Some((
                &init.scope,
                Some("fresh@example.test".into()),
                Some("Google AI Ultra"),
                false,
            )),
        )
        .await;
    // 人为把 nativeAt 设为 10 分钟前，使主动点击弹层满足方案 C（force_tui_email = true）。
    if let Some(id) = service.quota_identities.lock().await.get_mut(&instance) {
        id.set_native_at_for_test(now.saturating_sub(10 * 60 * 1000));
    }
    let fresh_usage = json!({
        "source": "antigravity-native-usage",
        "observedAtMs": now.saturating_sub(5_000),
        "hostLocal": false,
        "groups": [{
            "id": "gemini",
            "fiveHour": {"usedPercentage": 2.0, "resetsAt": five_reset},
            "sevenDay": {"usedPercentage": 1.0, "resetsAt": seven_reset}
        }]
    });
    service
        .quota_snapshots
        .publish(&binding, &owner.scope, &fresh_usage, false);
    service.quota_usage_cache.lock().await.insert(
        instance.clone(),
        CachedQuotaUsage {
            config: cfg.clone(),
            scope: owner.scope.clone(),
            checked: Some(Instant::now()),
            retained: Some(fresh_usage),
            failure: Value::Null,
            tier_probe: None,
            cli_usage_unsupported: false,
            cli_login_status_unsupported: false,
        },
    );

    let result = service
        .subscription_usage_for_request(cfg.clone(), true, true, false, None, true)
        .await
        .unwrap();
    assert_eq!(
        result["refreshing"], true,
        "方案 C 超过 5 分钟仍应触发后台 TUI 邮箱核对"
    );
    assert_eq!(
        result["usage"]["groups"][0]["fiveHour"]["metrics"]["usedTokens"], 100_000,
        "官方 60s 快照本身新鲜时，点击展开必须立即算出本地消耗而不空等后台 TUI"
    );
    let forecast = result["usage"]["groups"][0]["fiveHour"]["lastForecast"]["tokens"]
        .as_f64()
        .unwrap();
    assert!((forecast - 5_000_000.0).abs() < 1.0);
    service.release().await;
}
