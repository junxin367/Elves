use super::*;

fn local_cfg(executable: impl Into<String>) -> EnvConfig {
    EnvConfig {
        executable: executable.into(),
        ..Default::default()
    }
}

fn current_exe_cfg() -> EnvConfig {
    local_cfg(
        std::env::current_exe()
            .unwrap()
            .to_string_lossy()
            .into_owned(),
    )
}

fn wsl_cfg(distribution: &str, user: &str, executable: &str) -> EnvConfig {
    EnvConfig {
        distribution: distribution.into(),
        user: user.into(),
        executable: executable.into(),
    }
}

fn wsl_claude_us_cfg() -> EnvConfig {
    wsl_cfg("claude-us", "junes", "/home/junes/.local/bin/agy")
}

fn open_local_agy_test(exe_name: &str) -> (tempfile::TempDir, EnvConfig, Arc<Antigravity>) {
    let dir = tempfile::tempdir().unwrap();
    let cfg = local_cfg(dir.path().join(exe_name).to_string_lossy().into_owned());
    let service = Antigravity::open_for_test(dir.path()).unwrap();
    (dir, cfg, service)
}

async fn open_wsl_claude_us_owner(
    gemini_subdir: &str,
    email: &str,
) -> (
    tempfile::TempDir,
    PathBuf,
    EnvConfig,
    Arc<Antigravity>,
    Identity,
) {
    let dir = tempfile::tempdir().unwrap();
    let gemini = dir.path().join(gemini_subdir);
    let cfg = wsl_claude_us_cfg();
    let service = Antigravity::open_for_test(dir.path()).unwrap();
    *service.test_gemini_root.lock().unwrap() = Some(gemini.clone());
    let initial = service.quota_identity(&cfg).await;
    let owner = confirm_identity(
        &service,
        &cfg,
        &initial.scope,
        Some(email),
        Some("Google AI Ultra"),
        false,
    )
    .await;
    (dir, gemini, cfg, service, owner)
}

fn write_app_storage_user(root: &Path, email: &str) {
    let app = root.join("fixture-agy/app_storage.json");
    std::fs::create_dir_all(app.parent().unwrap()).unwrap();
    std::fs::write(
        &app,
        json!({"agy.onboarding.lastLoginUsername": email}).to_string(),
    )
    .unwrap();
}

fn rfc3339_ms(raw: &str) -> u64 {
    chrono::DateTime::parse_from_rfc3339(raw)
        .unwrap()
        .timestamp_millis() as u64
}

fn ts_offset_rfc3339(base_ms: u64, delta_ms: i64) -> String {
    let ts_ms = (base_ms as i64).saturating_add(delta_ms);
    chrono::DateTime::<chrono::Utc>::from_timestamp_millis(ts_ms)
        .unwrap()
        .to_rfc3339()
}

fn five_hour_spec(group_id: &str, end_ms: u64) -> ActiveWindowSpec {
    let start_ms = end_ms - 5 * 3600 * 1000;
    ActiveWindowSpec {
        group_id: group_id.into(),
        window_key: "fiveHour".into(),
        start_ms,
        end_ms,
        scan_start_ms: start_ms,
    }
}

fn write_transcript_lines(
    gemini: &Path,
    product: &str,
    session_id: &str,
    lines: &[&str],
) -> PathBuf {
    let logs = gemini
        .join(product)
        .join("brain")
        .join(session_id)
        .join(".system_generated")
        .join("logs");
    std::fs::create_dir_all(&logs).unwrap();
    let path = logs.join("transcript_full.jsonl");
    let body = if lines.is_empty() {
        String::new()
    } else {
        format!("{}\n", lines.join("\n"))
    };
    std::fs::write(&path, body).unwrap();
    path
}

fn set_file_mtime_ms(path: &Path, ms: u64) {
    std::fs::OpenOptions::new()
        .write(true)
        .open(path)
        .unwrap()
        .set_modified(UNIX_EPOCH + Duration::from_millis(ms))
        .unwrap();
}

fn cli_usage_bucket(id: &str, window: &str, remaining: f64, reset_time: &str) -> Value {
    json!({
        "id": id,
        "window": window,
        "remaining_fraction": remaining,
        "reset_time": reset_time,
    })
}

fn cli_usage_group(name: &str, description: Option<&str>, buckets: Vec<Value>) -> Value {
    let mut group = json!({ "name": name, "buckets": buckets });
    if let Some(desc) = description {
        group["description"] = json!(desc);
    }
    group
}

fn cli_usage_doc(groups: Vec<Value>, conversation_id: Option<&str>) -> Value {
    let mut doc = json!({
        "status": "SUCCESS",
        "command": { "name": "usage", "data": { "groups": groups } },
    });
    if let Some(cid) = conversation_id {
        doc["conversation_id"] = json!(cid);
    }
    doc
}

fn gemini_usage_snapshot(
    observed_at_ms: u64,
    host_local: Option<bool>,
    five_pct: f64,
    five_reset: Value,
    seven_pct: f64,
    seven_reset: Value,
) -> Value {
    let mut snap = json!({
        "source": "antigravity-native-usage",
        "observedAtMs": observed_at_ms,
        "groups": [{
            "id": "gemini",
            "fiveHour": { "usedPercentage": five_pct, "resetsAt": five_reset },
            "sevenDay": { "usedPercentage": seven_pct, "resetsAt": seven_reset },
        }],
    });
    if let Some(local) = host_local {
        snap["hostLocal"] = json!(local);
    }
    snap
}

async fn confirm_identity(
    service: &Antigravity,
    cfg: &EnvConfig,
    scope: &str,
    email: Option<&str>,
    tier: Option<&str>,
    signed_out: bool,
) -> Identity {
    service
        .update_quota_identity(
            cfg,
            Some((scope, email.map(str::to_owned), tier, signed_out)),
        )
        .await
}

async fn insert_usage_cache(
    service: &Antigravity,
    cfg: &EnvConfig,
    scope: &str,
    checked: Option<Instant>,
    retained: Option<Value>,
    failure: Value,
) {
    service.quota_usage_cache.lock().await.insert(
        cfg.instance_id(),
        CachedQuotaUsage {
            config: cfg.clone(),
            scope: scope.to_owned(),
            checked,
            retained,
            failure,
            tier_probe: None,
            cli_usage_unsupported: false,
            cli_login_status_unsupported: false,
            cli_incomplete_tui_fallback_at: None,
        },
    );
}

async fn publish_and_cache_usage(
    service: &Antigravity,
    cfg: &EnvConfig,
    scope: &str,
    usage: Value,
) {
    let binding = crate::quota_snapshot::binding("antigravity", cfg);
    service
        .quota_snapshots
        .publish(&binding, scope, &usage, false);
    insert_usage_cache(
        service,
        cfg,
        scope,
        Some(Instant::now()),
        Some(usage),
        Value::Null,
    )
    .await;
}

struct SeedAccountProfile<'a> {
    scope_suffix: &'a str,
    email: Option<&'a str>,
    plan: Option<&'a str>,
    subscription_type: Option<&'a str>,
    status: &'a str,
    observed_at: u64,
    rpc_verified_at: u64,
    last_used_at: u64,
    desktop: Option<&'a str>,
    meta_scope: &'a str,
    native_at: u64,
    tier_at: u64,
    changed_at: u64,
    changed_reason: Option<&'a str>,
}

fn seed_account_profile(root: &Path, cfg: &EnvConfig, spec: SeedAccountProfile<'_>) {
    let instance_id = cfg.instance_id();
    let account_scope = format!("agy:{instance_id}:{}", spec.scope_suffix);
    let mut metadata = json!({
        "config": cfg,
        "desktop": spec.desktop,
        "scope": spec.meta_scope,
        "nativeAt": spec.native_at,
        "tier": spec.subscription_type,
        "tierAt": spec.tier_at,
        "changedAt": spec.changed_at,
    });
    if let Some(reason) = spec.changed_reason {
        metadata["changedReason"] = json!(reason);
    }
    crate::account_profile::upsert_active_account(
        root,
        crate::account_profile::AccountProfileRecord {
            profile_id: crate::account_profile::account_profile_id(&instance_id, &account_scope),
            backend: "antigravity".to_owned(),
            instance_id,
            account_scope,
            email: spec.email.map(str::to_owned),
            plan: spec.plan.map(str::to_owned),
            subscription_type: spec.subscription_type.map(str::to_owned),
            status: spec.status.to_owned(),
            observed_at: spec.observed_at,
            rpc_verified_at: spec.rpc_verified_at,
            last_used_at: spec.last_used_at,
            metadata,
        },
    )
    .unwrap();
}

#[allow(clippy::too_many_arguments)]
fn seed_active_email_profile(
    root: &Path,
    cfg: &EnvConfig,
    email: &str,
    plan: &str,
    subscription_type: &str,
    ts: u64,
    meta_scope: &str,
    changed_at: u64,
    changed_reason: Option<&str>,
) {
    let suffix = format!("email:{email}");
    seed_account_profile(
        root,
        cfg,
        SeedAccountProfile {
            scope_suffix: &suffix,
            email: Some(email),
            plan: Some(plan),
            subscription_type: Some(subscription_type),
            status: "active",
            observed_at: ts,
            rpc_verified_at: ts,
            last_used_at: ts,
            desktop: None,
            meta_scope,
            native_at: ts,
            tier_at: ts,
            changed_at,
            changed_reason,
        },
    );
}

#[allow(clippy::too_many_arguments)]
fn seed_pending_profile(
    root: &Path,
    cfg: &EnvConfig,
    meta_scope: &str,
    desktop: Option<&str>,
    plan: Option<&str>,
    subscription_type: Option<&str>,
    observed_at: u64,
    last_used_at: u64,
    tier_at: u64,
    changed_at: u64,
) {
    let suffix = format!("pending:{meta_scope}");
    seed_account_profile(
        root,
        cfg,
        SeedAccountProfile {
            scope_suffix: &suffix,
            email: None,
            plan,
            subscription_type,
            status: "active",
            observed_at,
            rpc_verified_at: observed_at,
            last_used_at,
            desktop,
            meta_scope,
            native_at: 0,
            tier_at,
            changed_at,
            changed_reason: None,
        },
    );
}

#[cfg(windows)]
fn assert_five_hour_pct(res: &Value, expected: f64) {
    let actual = res["usage"]["fiveHour"]["usedPercentage"].as_f64().unwrap();
    assert!(
        (actual - expected).abs() < 1e-6,
        "fiveHour.usedPercentage 期望 {expected}，实际 {actual}"
    );
}

#[cfg(windows)]
fn write_fake_acp_fixed(root: &Path, id: &str, name: &str) {
    write_fake_acp_script(root, FakeAcpTier::Fixed { id, name });
}

#[cfg(windows)]
enum FakeAcpTier<'a> {
    Fixed { id: &'a str, name: &'a str },
    FromTierFile,
}

#[cfg(windows)]
fn write_fake_acp_script(root: &Path, tier: FakeAcpTier<'_>) {
    let (preamble, list_branch, auth_branch) = match tier {
        FakeAcpTier::Fixed { id, name } => (
            String::new(),
            "    $resp = @{ jsonrpc='2.0'; id=$req.id; result=@{ sessions=@() } }".to_owned(),
            format!(
                "    $resp = @{{ jsonrpc='2.0'; id=$req.id; result=@{{ _meta=@{{ antigravity=@{{ tier=@{{ id='{id}'; name='{name}' }} }} }} }} }}"
            ),
        ),
        FakeAcpTier::FromTierFile => (
            "$tier = ([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'tier.txt'))).Trim()\n"
                .to_owned(),
            concat!(
                "    if ($tier -eq 'fail') {\n",
                "      $resp = @{ jsonrpc='2.0'; id=$req.id; error=@{ code=-32000; message='Authentication required' } }\n",
                "    } else {\n",
                "      $resp = @{ jsonrpc='2.0'; id=$req.id; result=@{ sessions=@() } }\n",
                "    }"
            )
            .to_owned(),
            concat!(
                "    if ([string]::IsNullOrEmpty($tier)) {\n",
                "      $resp = @{ jsonrpc='2.0'; id=$req.id; result=@{} }\n",
                "    } else {\n",
                "      $resp = @{ jsonrpc='2.0'; id=$req.id; result=@{ _meta=@{ antigravity=@{ tier=@{ id='g1-tier'; name=$tier } } } } }\n",
                "    }"
            )
            .to_owned(),
        ),
    };
    let script = format!(
        "\n{preamble}while ($null -ne ($line = [Console]::In.ReadLine())) {{\n  if ([string]::IsNullOrWhiteSpace($line)) {{ continue }}\n  $req = $line | ConvertFrom-Json\n  if ($req.method -eq 'initialize') {{\n    $resp = @{{ jsonrpc='2.0'; id=$req.id; result=@{{ protocolVersion=1; agentCapabilities=@{{ _meta=@{{ antigravity=@{{ tier=$true }} }} }} }} }}\n  }} elseif ($req.method -eq 'session/list') {{\n{list_branch}\n  }} elseif ($req.method -eq 'authenticate') {{\n{auth_branch}\n  }} else {{ continue }}\n  [Console]::Out.WriteLine(($resp | ConvertTo-Json -Depth 10 -Compress))\n  [Console]::Out.Flush()\n}}\n"
    );
    std::fs::write(root.join("fake-acp.ps1"), script).unwrap();
}

#[cfg(windows)]
enum FakeUsageHandler<'a> {
    None,
    ExitFail,
    Script { log_line: &'a str },
}

#[cfg(windows)]
struct FakeAgyCmdOpts<'a> {
    acp_log_line: Option<&'a str>,
    usage_handler: FakeUsageHandler<'a>,
    tui_log_line: Option<&'a str>,
    tui_script: &'a str,
}

#[cfg(windows)]
fn write_fake_agy_cmd(root: &Path, opts: FakeAgyCmdOpts<'_>) -> PathBuf {
    let mut lines = vec![
        "@echo off".to_owned(),
        "if /I \"%~1\"==\"acp\" goto :acp".to_owned(),
    ];
    if !matches!(opts.usage_handler, FakeUsageHandler::None) {
        lines.push("if /I \"%~1\"==\"usage\" goto :usage".to_owned());
    }
    lines.push(
        "if /I \"%~1\"==\"login\" (echo Error: unexpected argument \"login\". 1>&2 & exit /b 0)"
            .to_owned(),
    );
    if let Some(tui_log) = opts.tui_log_line {
        lines.push(tui_log.to_owned());
    }
    lines.push(format!(
        "powershell.exe -NoLogo -NoProfile -NonInteractive -File \"%~dp0{}\"",
        opts.tui_script
    ));
    lines.push("exit /b %ERRORLEVEL%".to_owned());
    lines.push(":acp".to_owned());
    if let Some(acp_log) = opts.acp_log_line {
        lines.push(acp_log.to_owned());
    }
    lines.push(
        "powershell.exe -NoLogo -NoProfile -NonInteractive -File \"%~dp0fake-acp.ps1\"".to_owned(),
    );
    lines.push("exit /b %ERRORLEVEL%".to_owned());
    match opts.usage_handler {
        FakeUsageHandler::None => {}
        FakeUsageHandler::ExitFail => {
            lines.push(":usage".to_owned());
            lines.push("exit /b 1".to_owned());
        }
        FakeUsageHandler::Script { log_line } => {
            lines.push(":usage".to_owned());
            lines.push(log_line.to_owned());
            lines.push(
                "powershell.exe -NoLogo -NoProfile -NonInteractive -File \"%~dp0fake-usage.ps1\""
                    .to_owned(),
            );
            lines.push("exit /b %ERRORLEVEL%".to_owned());
        }
    }
    let cli = root.join("fake-agy.cmd");
    std::fs::write(&cli, format!("{}\r\n", lines.join("\r\n"))).unwrap();
    cli
}

#[cfg(windows)]
fn write_fake_usage_script(root: &Path, extra_branches: &str) {
    let script = format!(
        "\n$mode = ([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'usage-mode.txt'))).Trim()\n{extra_branches}\n$payload = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'usage-reply.json'))\n[Console]::Out.WriteLine($payload)\nexit 0\n"
    );
    std::fs::write(root.join("fake-usage.ps1"), script).unwrap();
}

#[cfg(windows)]
fn fixed_tui_publish_body(email: &str, five_h_remaining: f64, weekly_remaining: f64) -> String {
    format!(
        "  $data = @{{\n    email = '{email}'\n    agent_state = 'idle'\n    conversation_id = ''\n    quota = @{{\n      'gemini-5h' = @{{ remaining_fraction = {five_h_remaining}; reset_time = '1970-01-01T00:00:00Z' }}\n      'gemini-weekly' = @{{ remaining_fraction = {weekly_remaining}; reset_time = '1970-01-01T00:00:00Z' }}\n    }}\n  }}"
    )
}

#[cfg(windows)]
fn write_fake_tui_script(
    root: &Path,
    file_name: &str,
    publish_body: &str,
    boot_sleep_ms: u64,
    log_usage_calls: bool,
) {
    let log_line = if log_usage_calls {
        "      [IO.File]::AppendAllText((Join-Path $PSScriptRoot 'calls.txt'), \"query`n\")\n"
    } else {
        ""
    };
    let script = format!(
        "\n$script:boot = $true\nfunction Publish-Quota {{\n{publish_body}\n  if ($script:boot) {{ $data.quota = [pscustomobject]@{{}}; $data.email = ''; $script:boot = $false }}\n  [IO.File]::WriteAllText($env:ELVES_AGY_QUOTA_STATUS, ($data | ConvertTo-Json -Depth 12 -Compress), [Text.UTF8Encoding]::new($false))\n}}\n[IO.File]::WriteAllText($env:ELVES_AGY_QUOTA_STATUS, '{{\"agent_state\":\"authenticating\"}}')\nStart-Sleep -Milliseconds {boot_sleep_ms}\nPublish-Quota\n$text = ''\nwhile ($true) {{\n  $key = [Console]::ReadKey($true)\n  if ([int]$key.KeyChar -eq 3) {{ exit }}\n  if ([int]$key.KeyChar -in 21,27) {{ $text = ''; continue }}\n  if ($key.Key -eq 'Enter') {{\n    if ($text -eq '/usage') {{\n{log_line}      Publish-Quota\n      [Console]::WriteLine('Models & Quota')\n    }}\n    $text = ''\n  }} else {{ $text += $key.KeyChar }}\n}}\n"
    );
    std::fs::write(root.join(file_name), script).unwrap();
}

#[cfg(windows)]
fn future_rfc3339(now_utc: chrono::DateTime<chrono::Utc>, delta: chrono::Duration) -> String {
    (now_utc + delta).to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

#[cfg(windows)]
fn read_trimmed_lines(root: &Path, name: &str) -> Vec<String> {
    std::fs::read_to_string(root.join(name))
        .unwrap_or_default()
        .lines()
        .map(str::trim)
        .map(str::to_owned)
        .collect()
}

#[cfg(windows)]
fn count_file_lines(root: &Path, name: &str) -> usize {
    std::fs::read_to_string(root.join(name))
        .unwrap_or_default()
        .lines()
        .count()
}

#[cfg(windows)]
async fn set_usage_cache_checked(service: &Antigravity, cfg: &EnvConfig, checked: Instant) {
    service
        .quota_usage_cache
        .lock()
        .await
        .get_mut(&cfg.instance_id())
        .unwrap()
        .checked = Some(checked);
}

#[cfg(windows)]
async fn wait_usage_settled(
    service: &Arc<Antigravity>,
    cfg: &EnvConfig,
    max_polls: usize,
) -> Value {
    let timeout =
        Duration::from_millis((max_polls as u64).saturating_mul(50)).max(Duration::from_secs(20));
    let deadline = tokio::time::Instant::now() + timeout;
    let lock = service
        .lock(&format!("quota-usage:{}", cfg.instance_id()))
        .await;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            panic!("AGY 后台刷新未在预期时间内完成（超过 {timeout:?}）");
        }
        // 事件驱动等待后台刷新释放 `quota-usage:{instance}` 并发锁，既避免 50ms 盲轮询又兼容并行子进程抖动。
        let guard = tokio::time::timeout(remaining, lock.lock())
            .await
            .unwrap_or_else(|_| panic!("AGY 后台刷新未在预期时间内完成（超过 {timeout:?}）"));
        drop(guard);
        let res = service
            .subscription_usage(cfg.clone(), true, false, false)
            .await
            .unwrap();
        if res["refreshing"] != true {
            return res;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

#[cfg(windows)]
async fn expire_and_refresh_usage(
    service: &Arc<Antigravity>,
    cfg: &EnvConfig,
    max_polls: usize,
) -> Value {
    set_usage_cache_checked(service, cfg, Instant::now() - USAGE_REFRESH).await;
    let _ = service
        .subscription_usage(cfg.clone(), true, false, false)
        .await
        .unwrap();
    wait_usage_settled(service, cfg, max_polls).await
}

#[cfg(windows)]
async fn run_live_dual_channel_check(
    root: &Path,
    cfg: &EnvConfig,
    email_err: &str,
    tier_err: &str,
    groups_err: &str,
) {
    let service = Antigravity::open_for_test(root).unwrap();
    let res = service
        .subscription_usage(cfg.clone(), true, false, false)
        .await
        .unwrap();
    let email = res["profile"]["accountEmail"].as_str().unwrap_or("");
    let tier = res["profile"]["subscriptionType"].as_str().unwrap_or("");
    assert!(email.contains('@'), "{email_err}: {res}");
    assert!(!tier.is_empty(), "{tier_err}: {res}");
    assert_eq!(res["usage"]["accountEmail"].as_str(), Some(email));
    assert_eq!(res["usage"]["subscriptionType"].as_str(), Some(tier));
    assert!(
        res["usage"]["groups"]
            .as_array()
            .is_some_and(|g| !g.is_empty()),
        "{groups_err}: {res}"
    );
    let (cached_email, cached_plan) = service.cached_account_profile(cfg).await;
    assert_eq!(cached_email.as_deref(), Some(email));
    assert!(cached_plan.as_deref().is_some_and(|p| !p.is_empty()));
    service.release().await;
}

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
    write_app_storage_user(root, "junxin6376@gmail.com");
    let cfg = current_exe_cfg();
    let service = Antigravity::open_for_test(root).unwrap();

    // 1. 复现线上事故链路：登出后先经无 stderr 邮箱的 ACP 拿到 Ultra，再由 TUI statusLine 确认邮箱，两者必须同时保留。
    let initial = service.quota_identity(&cfg).await;
    assert_eq!(initial.email.as_deref(), Some("junxin6376@gmail.com"));
    let logged_out = confirm_identity(&service, &cfg, &initial.scope, None, None, true).await;
    assert!(logged_out.signed_out && logged_out.email.is_none() && logged_out.tier().is_none());

    let acp_recovered = confirm_identity(
        &service,
        &cfg,
        &logged_out.scope,
        None,
        Some("Google AI Ultra"),
        false,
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

    let tui_confirmed = confirm_identity(
        &service,
        &cfg,
        &acp_recovered.scope,
        Some("junxin6376@gmail.com"),
        None,
        false,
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
    let switched = confirm_identity(
        &service,
        &cfg,
        &tui_confirmed.scope,
        Some("other@gmail.com"),
        None,
        false,
    )
    .await;
    assert_eq!(switched.email.as_deref(), Some("other@gmail.com"));
    assert!(switched.tier().is_none(), "换号必须清除上一账号的订阅等级");
    assert_ne!(switched.scope, tui_confirmed.scope);

    // 3. 复现已落盘的半恢复空邮箱记录（desktop 有值、status=active、email/tier 全空）可经双通道自动自愈。
    let stuck_dir = tempfile::tempdir().unwrap();
    let stuck_root = stuck_dir.path();
    write_app_storage_user(stuck_root, "junxin6376@gmail.com");
    seed_pending_profile(
        stuck_root,
        &cfg,
        "stuck-scope-1",
        Some("junxin6376@gmail.com"),
        None,
        None,
        0,
        1796004074272u64,
        0,
        1796004074272u64,
    );
    let stuck_service = Antigravity::open_for_test(stuck_root).unwrap();
    let loaded = stuck_service.quota_identity(&cfg).await;
    assert_eq!(loaded.scope, "stuck-scope-1");
    let after_acp = confirm_identity(
        &stuck_service,
        &cfg,
        &loaded.scope,
        None,
        Some("Google AI Ultra"),
        false,
    )
    .await;
    assert_eq!(after_acp.tier(), Some("Google AI Ultra"));
    let after_tui = confirm_identity(
        &stuck_service,
        &cfg,
        &after_acp.scope,
        Some("junxin6376@gmail.com"),
        None,
        false,
    )
    .await;
    assert_eq!(after_tui.email.as_deref(), Some("junxin6376@gmail.com"));
    assert_eq!(after_tui.tier(), Some("Google AI Ultra"));

    // 4. 账号与版本标签作为多端统一持久数据，超过 72 小时（例如 8 天）仍保留展示，
    // 仅标记需定期复核，绝不自动清空；重启重新打开仍完整复用。
    let aged_dir = tempfile::tempdir().unwrap();
    let aged_root = aged_dir.path();
    let wsl_cfg = wsl_cfg("Ubuntu", "dev", "/usr/local/bin/agy");
    let eight_days_ago = now_ms().saturating_sub(8 * 24 * 60 * 60 * 1000);
    seed_active_email_profile(
        aged_root,
        &wsl_cfg,
        "wsl.user@example.test",
        "Ultra",
        "Google AI Ultra",
        eight_days_ago,
        "wsl-persistent-scope",
        eight_days_ago,
        None,
    );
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
    write_app_storage_user(root, "settings.user@example.test");
    let cli = write_fake_agy_cmd(
        root,
        FakeAgyCmdOpts {
            acp_log_line: Some(">>\"%~dp0acusage-calls.txt\" echo acp"),
            usage_handler: FakeUsageHandler::None,
            tui_log_line: Some(">>\"%~dp0starts.txt\" echo start"),
            tui_script: "fake.ps1",
        },
    );
    write_fake_acp_fixed(root, "g1-ultra", "Google AI Ultra");
    write_fake_tui_script(
        root,
        "fake.ps1",
        &fixed_tui_publish_body("settings.user@example.test", 0.8, 0.7),
        120,
        false,
    );
    let cfg = local_cfg(cli.to_string_lossy().into_owned());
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
    let tier_file = root.join("tier.txt");
    let set_tier = |tier: &str| std::fs::write(&tier_file, tier).unwrap();
    write_app_storage_user(root, "first@example.test");
    set_tier("Google AI Ultra");
    // 隔离夹具分别模拟官方 TUI（只返回 email + quota，不含 plan_tier）、官方 ACP（返回 _meta.antigravity.tier、0 行 stderr）
    // 与不可用的 usage 兜底（便于本用例专注验证 TUI 复用与失败退避；usage 兜底成功链路见专用回归测试）。
    let cli = write_fake_agy_cmd(
        root,
        FakeAgyCmdOpts {
            acp_log_line: Some(">>\"%~dp0acusage-calls.txt\" echo acp"),
            usage_handler: FakeUsageHandler::ExitFail,
            tui_log_line: Some(">>\"%~dp0starts.txt\" echo start"),
            tui_script: "fake.ps1",
        },
    );
    write_fake_acp_script(root, FakeAcpTier::FromTierFile);
    write_fake_tui_script(
        root,
        "fake.ps1",
        r#"  if (-not $script:boot) {
    $gatePath = Join-Path $PSScriptRoot 'gate-first.flag'
    if ([IO.File]::Exists($gatePath)) {
      [IO.File]::WriteAllText((Join-Path $PSScriptRoot 'first-inflight.flag'), '1')
      $gateStart = [DateTime]::UtcNow
      while ([IO.File]::Exists($gatePath) -and ([DateTime]::UtcNow - $gateStart).TotalSeconds -lt 20) {
        Start-Sleep -Milliseconds 20
      }
    }
  }
  $body = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'reply.json'))
  if ($body -eq 'error') { [Console]::WriteLine('Statusline Error'); return }
  $data = $body | ConvertFrom-Json
  $account = Get-Content (Join-Path $PSScriptRoot 'fixture-agy/app_storage.json') -Raw | ConvertFrom-Json
  $email = if ($data.status -eq 'ERROR') { '' } else { $account.'agy.onboarding.lastLoginUsername' }
  $data | Add-Member -NotePropertyName email -NotePropertyValue $email -Force
  $data | Add-Member -NotePropertyName agent_state -NotePropertyValue 'idle' -Force
  $data | Add-Member -NotePropertyName conversation_id -NotePropertyValue '' -Force"#,
        150,
        true,
    );
    let reply = root.join("reply.json");
    let valid = json!({"quota":{
        "gemini-5h":{"remaining_fraction":0.75,"reset_time":"1970-01-01T00:00:00Z"},
        "gemini-weekly":{"remaining_fraction":0.6,"reset_time":"1970-01-01T00:00:00Z"}}});
    std::fs::write(&reply, valid.to_string()).unwrap();
    let count = |name| count_file_lines(root, name);
    let cfg = local_cfg(cli.to_string_lossy().into_owned());
    let service = Antigravity::open_for_test(root).unwrap();
    let query = || service.subscription_usage(cfg.clone(), true, false, false);

    // 通过门控文件确定性挂起首次在途查询，确保第二个并发请求必然撞上持锁在途态并立即返回 refreshing=true。
    struct RemoveFileOnDrop(PathBuf);
    impl Drop for RemoveFileOnDrop {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }
    let gate_file = root.join("gate-first.flag");
    let inflight_signal = root.join("first-inflight.flag");
    std::fs::write(&gate_file, "hold").unwrap();
    let gate_guard = RemoveFileOnDrop(gate_file);

    let first_task = {
        let service = service.clone();
        let cfg = cfg.clone();
        tokio::spawn(async move { service.subscription_usage(cfg, true, false, false).await })
    };
    tokio::time::timeout(Duration::from_secs(20), async {
        while !inflight_signal.exists() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("首次同步额度查询应在超时内进入假 TUI 采集门控");

    let second_concurrent = tokio::time::timeout(Duration::from_secs(2), query())
        .await
        .expect("已有首次查询持锁在途时并发请求不得阻塞")
        .unwrap();
    assert_eq!(
        second_concurrent["refreshing"], true,
        "已有首次查询持锁在途时并发请求必须确定性返回 refreshing=true: {second_concurrent}"
    );
    assert!(
        second_concurrent["cacheStatus"]["retryAfterMs"].is_null(),
        "已有首次查询持锁在途时并发请求不得携带 retryAfterMs: {second_concurrent}"
    );

    drop(gate_guard);
    let first = tokio::time::timeout(Duration::from_secs(25), first_task)
        .await
        .expect("首次同步查询在放行门控后应及时返回完整额度")
        .unwrap()
        .unwrap();
    assert!(
        first["cacheStatus"]["retryAfterMs"]
            .as_u64()
            .is_some_and(|ms| ms > 0 && ms <= 60_000)
    );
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
    set_usage_cache_checked(&service, &cfg, Instant::now() - USAGE_REFRESH).await;
    let kick = query().await.unwrap();
    assert_eq!(
        kick["refreshing"], true,
        "已有完整缓存到期时应立即返回旧值并转入后台异步刷新"
    );
    assert_eq!(
        kick["usage"]["observedAtMs"],
        first["usage"]["observedAtMs"]
    );
    let refreshed = wait_usage_settled(&service, &cfg, 80).await;
    assert_eq!(refreshed["usage"]["subscriptionType"], "Google AI Ultra");
    assert_eq!(count("calls.txt"), 2);
    assert_eq!(count("starts.txt"), 1, "到期自动查询复用同一 TUI");
    assert_eq!(
        count("acusage-calls.txt"),
        1,
        "同账号等级缓存有效时不重复启动 ACP"
    );
    set_usage_cache_checked(&service, &cfg, Instant::now() - USAGE_REFRESH).await;
    std::fs::write(&reply, "error").unwrap();
    let kick_fail = query().await.unwrap();
    assert_eq!(kick_fail["refreshing"], true);
    let failed = wait_usage_settled(&service, &cfg, 80).await;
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
    set_usage_cache_checked(
        &service,
        &cfg,
        Instant::now() - MANUAL_FAILURE_RETRY - Duration::from_secs(1),
    )
    .await;
    let manual_kick = service
        .subscription_usage(cfg.clone(), true, false, true)
        .await
        .unwrap();
    assert_eq!(
        manual_kick["refreshing"], true,
        "失败超过 5 秒后手动点击应立即启动后台重试"
    );
    let recovered = wait_usage_settled(&service, &cfg, 80).await;
    assert!(
        recovered["cacheStatus"]["error"].is_null(),
        "重试成功后应清除失败状态: {recovered}"
    );
    assert!(
        count("calls.txt") > attempts,
        "手动重试应触发新一轮真实 TUI 采集"
    );
    let old = service.quota_identity(&cfg).await;
    write_app_storage_user(root, "second@example.test");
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
    write_app_storage_user(root, "third@example.test");
    set_tier("fail");
    let third = query().await.unwrap();
    assert_eq!(third["usage"]["accountEmail"], "third@example.test");
    assert!(third["usage"]["subscriptionType"].is_null());
    assert_eq!(count("acusage-calls.txt"), 3);
    let third_again = expire_and_refresh_usage(&service, &cfg, 80).await;
    assert_eq!(third_again["usage"]["accountEmail"], "third@example.test");
    assert_eq!(
        count("acusage-calls.txt"),
        3,
        "ACP 等级探测失败后在退避期内不重复触发"
    );
    let mut signed_out = valid.clone();
    signed_out["status"] = json!("ERROR");
    std::fs::write(&reply, signed_out.to_string()).unwrap();
    let out = expire_and_refresh_usage(&service, &cfg, 80).await;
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
        cli_incomplete_tui_fallback_at: None,
    };
    let healthy = entry(Duration::from_secs(20), Value::Null);
    assert!(cached_quota_usage(Some(&healthy), &cfg, "s1", false).0);
    assert!(
        cached_quota_usage(Some(&healthy), &cfg, "s1", true).0,
        "健康缓存不受手动点击影响"
    );
    assert!(
        healthy
            .checked
            .and_then(|checked| crate::cache::retry_after_ms(
                checked,
                quota_cache_cooldown(&healthy, false)
            ))
            .is_some_and(|ms| ms > 30_000 && ms <= 41_000)
    );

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
    assert!(
        transient
            .checked
            .and_then(|checked| crate::cache::retry_after_ms(
                checked,
                quota_cache_cooldown(&transient, false)
            ))
            .is_some_and(|ms| ms > 0 && ms <= 8_000)
    );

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

    let now = now_ms();
    let expired_agy = json!({
        "source": "antigravity-native-usage",
        "observedAtMs": now - 60_000,
        "groups": [{
            "id": "gemini",
            "fiveHour": {"usedPercentage": 0.0, "resetsAt": now + 3600_000},
            "sevenDay": {"usedPercentage": 100.0, "resetsAt": now - 2_000}
        }]
    });
    let crossed_entry = CachedQuotaUsage {
        retained: Some(expired_agy.clone()),
        ..entry(Duration::from_secs(20), Value::Null)
    };
    assert!(
        !cached_quota_usage(Some(&crossed_entry), &cfg, "s1", false).0,
        "AGY 窗口在上次查询（20s 前）后刚跨过重置时刻，须立即绕过 60s 冷却触发 1 次强制刷新"
    );
    let still_expired_entry = CachedQuotaUsage {
        retained: Some(expired_agy.clone()),
        ..entry(Duration::from_secs(1), Value::Null)
    };
    assert!(
        cached_quota_usage(Some(&still_expired_entry), &cfg, "s1", false).0,
        "跨过 resetsAt 刷新完成后仅过 1s，应命中 60s 正常缓存"
    );
    // AGY-019：跨过 resetsAt 触发 1 次即时重探后，即使上游闲置分组仍原样返回旧 resetsAt（now - 20s），
    // 16s 后必须仍命中 60s 正常缓存而非落入 15s 重试循环，且 retryAfterMs 反映 60s 周期。
    let refreshed_with_stale_idle_reset = json!({
        "source": "antigravity-native-usage",
        "observedAtMs": now - 16_000,
        "groups": [
            {
                "id": "gemini",
                "fiveHour": {"usedPercentage": 25.0, "resetsAt": now + 3600_000},
                "sevenDay": {"usedPercentage": 10.0, "resetsAt": now + 5 * 86_400_000}
            },
            {
                "id": "idle-model",
                "fiveHour": {"usedPercentage": 0.0, "resetsAt": now - 20_000}
            }
        ]
    });
    let after_single_reprobe = CachedQuotaUsage {
        retained: Some(refreshed_with_stale_idle_reset.clone()),
        ..entry(Duration::from_secs(16), Value::Null)
    };
    assert!(
        cached_quota_usage(Some(&after_single_reprobe), &cfg, "s1", false).0,
        "闲置分组已重探 1 次后仍返回旧 resetsAt 时，16s 后必须命中 60s 缓存，禁止触发 15s 重试循环"
    );
    assert!(
        cached_quota_usage(Some(&after_single_reprobe), &cfg, "s1", true).0,
        "健康多分组缓存（含已到期闲置分组）不受手动展开影响，维持 60s 周期"
    );
    assert_eq!(
        quota_cache_cooldown(&after_single_reprobe, false),
        USAGE_REFRESH
    );
    let after_60s = CachedQuotaUsage {
        retained: Some(refreshed_with_stale_idle_reset),
        ..entry(Duration::from_secs(61), Value::Null)
    };
    assert!(
        !cached_quota_usage(Some(&after_60s), &cfg, "s1", false).0,
        "满 60s 后按正常周期刷新"
    );
    let unauth_expired_entry = CachedQuotaUsage {
        retained: Some(expired_agy),
        ..entry(
            Duration::from_secs(20),
            crate::cache::failure("unauthenticated", "401"),
        )
    };
    assert!(
        cached_quota_usage(Some(&unauth_expired_entry), &cfg, "s1", false).0,
        "未登录态即使旧快照已过期，仍保持 60s 自动退避"
    );
}

#[cfg(windows)]
#[tokio::test]
#[ignore = "需要本机已登录官方 agy CLI 的真实双通道（TUI 邮箱/额度 + ACP 版本等级）联调验收（会设置进程级 service_executable，须设 ELVES_LIVE_AGY_TEST=1 并单线程手工运行）"]
async fn live_real_local_agy_dual_channel_quota_email_and_tier() {
    assert_eq!(
        std::env::var("ELVES_LIVE_AGY_TEST").as_deref(),
        Ok("1"),
        "该实机联调会修改进程级 service_executable 并调用真实 agy.exe，请设置 ELVES_LIVE_AGY_TEST=1 后配合 -- --ignored --test-threads=1 运行"
    );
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
    let exe = std::env::var_os("ELVES_LIVE_AGY_EXE")
        .filter(|raw| !raw.is_empty())
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| {
            directories::BaseDirs::new()
                .unwrap()
                .data_local_dir()
                .join("agy/bin/agy.exe")
        });
    assert!(exe.is_file(), "未找到本机官方 agy.exe: {}", exe.display());
    let dir = tempfile::tempdir().unwrap();
    let cfg = local_cfg(exe.to_string_lossy().into_owned());
    // 预置空的半恢复账号记录，验证真实双通道可自动补齐邮箱与版本。
    seed_pending_profile(
        dir.path(),
        &cfg,
        "live-stuck-scope",
        None,
        None,
        None,
        0,
        1796004074272u64,
        0,
        1796004074272u64,
    );
    run_live_dual_channel_check(
        dir.path(),
        &cfg,
        "真实 TUI 应返回有效邮箱",
        "真实 ACP 应补齐有效订阅等级",
        "真实 TUI 应返回非空额度分组",
    )
    .await;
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
    seed_pending_profile(
        dir.path(),
        &cfg,
        "live-wsl-stuck-scope",
        None,
        Some("Ultra"),
        Some("Google AI Ultra"),
        1796004074272u64,
        1796004074272u64,
        1796004074272u64,
        0,
    );
    run_live_dual_channel_check(
        dir.path(),
        &cfg,
        "WSL 真实 TUI 应跳过未信任主目录弹窗并返回有效邮箱",
        "WSL 真实双通道应保留有效订阅等级",
        "WSL 真实 TUI 应返回非空额度分组",
    )
    .await;
}

#[test]
fn isolated_cli_commands_preserve_program_and_wsl_login_environment() {
    let executable = std::env::current_exe().unwrap();
    let local = EnvConfig {
        executable: executable.to_string_lossy().into_owned(),
        ..EnvConfig::default()
    };
    let user_home_cmd = build_isolated_cli_command(&local, CliHomeMode::UserHome).unwrap();
    assert_eq!(user_home_cmd.as_std().get_program(), executable.as_os_str());
    assert_eq!(user_home_cmd.as_std().get_args().count(), 0);
    assert!(
        user_home_cmd.as_std().get_envs().any(|(k, v)| {
            k == super::super::quota_tui::AGY_DISABLE_AUTO_UPDATE_ENV
                && v == Some(std::ffi::OsStr::new(
                    super::super::quota_tui::AGY_DISABLE_AUTO_UPDATE_VALUE,
                ))
        }),
        "本机隔离 CLI 命令必须禁用 AGY 自动更新"
    );
    assert!(
        !user_home_cmd
            .as_std()
            .get_envs()
            .any(|(k, _)| k == "USERPROFILE" || k == "HOME"),
        "UserHome 模式不得覆盖 USERPROFILE 或 HOME"
    );
    if let Some(base) = directories::BaseDirs::new() {
        assert_eq!(
            user_home_cmd.as_std().get_current_dir(),
            Some(base.home_dir())
        );
    }

    let isolated_cmd = build_isolated_cli_command(&local, CliHomeMode::IsolatedNoMcp).unwrap();
    let expected_iso_home = local_isolated_agy_home_dir();
    assert_eq!(
        isolated_cmd.as_std().get_current_dir(),
        Some(expected_iso_home.as_path())
    );
    assert!(
        isolated_cmd
            .as_std()
            .get_envs()
            .any(|(k, v)| k == "USERPROFILE" && v == Some(expected_iso_home.as_os_str())),
        "IsolatedNoMcp 模式必须将 USERPROFILE 指向固定无 MCP 隔离目录"
    );
    assert!(
        isolated_cmd
            .as_std()
            .get_envs()
            .any(|(k, v)| k == "HOME" && v == Some(expected_iso_home.as_os_str())),
        "IsolatedNoMcp 模式必须将 HOME 指向固定无 MCP 隔离目录"
    );
    assert!(
        expected_iso_home.join(".gemini").join("config").is_dir(),
        "隔离目录须已创建空 .gemini/config"
    );

    #[cfg(windows)]
    {
        let config = EnvConfig {
            distribution: "fixture-distro".into(),
            user: "fixture-user".into(),
            executable: "/fixture/bin/agy".into(),
        };
        assert!(
            build_isolated_cli_command(&config, CliHomeMode::IsolatedNoMcp).is_err(),
            "build_isolated_cli_command 已移除 WSL 旧分支，应拒绝 WSL 配置"
        );
        // 生产路径统一经 wsl_lifecycle::build_wsl_graceful_command 启动，验证登录环境、无 MCP 隔离与参数透传。
        let command = super::super::wsl_lifecycle::build_wsl_graceful_command(
            &config,
            "fixture-token",
            CliHomeMode::IsolatedNoMcp,
            &["usage", "--json"],
        )
        .unwrap();
        assert_eq!(
            command.as_std().get_program(),
            crate::wsl_gateway::resolve_wsl_executable().as_os_str()
        );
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
            args[9].contains("AGY_CLI_DISABLE_AUTO_UPDATE=true")
                && args[9].contains(".cache/elves/agy-usage-home")
                && args[9].contains(".gemini/antigravity-cli"),
            "WSL 隔离包装脚本必须禁用 AGY 自动更新并准备目录软链，实际：{}",
            args[9]
        );
        assert_eq!(
            &args[10..],
            ["--", "fixture-token", "/fixture/bin/agy", "usage", "--json"]
        );
        let (graceful_cmd, token) =
            build_graceful_isolated_cli_command(&config, CliHomeMode::IsolatedNoMcp, &["models"])
                .unwrap();
        assert_eq!(
            graceful_cmd.as_std().get_program(),
            crate::wsl_gateway::resolve_wsl_executable().as_os_str()
        );
        assert!(token.as_deref().is_some_and(|t| !t.is_empty()));
    }
}

#[test]
fn local_isolated_agy_home_prepares_empty_config_and_prunes_stale_logs() {
    let temp = tempfile::tempdir().unwrap();
    let real_home = temp.path().join("real-home");
    let iso_home = temp.path().join("agy-usage-home");
    let real_marker = real_home.join(".gemini").join(AGY_UNIFIED_SESSION_MARKER);
    let iso_marker = iso_home.join(".gemini").join(AGY_UNIFIED_SESSION_MARKER);

    // 1) 真实目录无统一会话标记时，不创建标记文件
    prepare_local_isolated_agy_home_at(&iso_home, Some(&real_home)).unwrap();
    assert!(iso_home.join(".gemini").join("config").is_dir());
    assert!(
        !iso_marker.exists(),
        "真实 Home 未存在统一会话标记时不得伪造"
    );

    // 2) 真实目录存在 0 字节统一会话标记时，同步生成 0 字节标记供 agy 1.6.x 启用 keyring 认证
    std::fs::create_dir_all(real_marker.parent().unwrap()).unwrap();
    std::fs::write(&real_marker, b"").unwrap();
    prepare_local_isolated_agy_home_at(&iso_home, Some(&real_home)).unwrap();
    assert!(iso_marker.is_file(), "应同步创建统一会话存在性标记");
    assert_eq!(std::fs::metadata(&iso_marker).unwrap().len(), 0);

    // 3) 模拟 agy logout 移除真实目录标记后，隔离目录残留标记须同步清除
    std::fs::remove_file(&real_marker).unwrap();
    prepare_local_isolated_agy_home_at(&iso_home, Some(&real_home)).unwrap();
    assert!(
        !iso_marker.exists(),
        "真实 Home 登出移除标记后隔离目录须同步清理"
    );

    let log_dir = iso_home.join(".gemini").join("antigravity-cli").join("log");
    std::fs::create_dir_all(&log_dir).unwrap();
    for idx in 1..=7 {
        let log_path = log_dir.join(format!("cli-20261213_00000{idx}.log"));
        std::fs::write(&log_path, format!("log-{idx}")).unwrap();
        let file = std::fs::OpenOptions::new()
            .write(true)
            .open(&log_path)
            .unwrap();
        let ts = UNIX_EPOCH + Duration::from_secs(1_700_000_000 + idx * 60);
        let _ = file.set_modified(ts);
    }
    let keep_txt = log_dir.join("keep.txt");
    std::fs::write(&keep_txt, "non-log").unwrap();
    let sub_dir = log_dir.join("nested");
    std::fs::create_dir_all(&sub_dir).unwrap();

    prune_isolated_agy_logs(&iso_home, 4);

    let mut remaining_logs: Vec<String> = std::fs::read_dir(&log_dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.path().extension().and_then(|s| s.to_str()) == Some("log"))
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    remaining_logs.sort();
    assert_eq!(
        remaining_logs,
        vec![
            "cli-20261213_000004.log",
            "cli-20261213_000005.log",
            "cli-20261213_000006.log",
            "cli-20261213_000007.log",
        ],
        "仅应保留最新 4 份 .log 日志"
    );
    assert!(keep_txt.is_file(), "非 .log 文件不得被清理");
    assert!(sub_dir.is_dir(), "子目录不得被清理");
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
    let mut child = build_isolated_cli_command(&config, CliHomeMode::UserHome)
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
    let raw = cli_usage_doc(
        vec![
            cli_usage_group(
                "Gemini Models",
                Some("Gemini 4 Neon"),
                vec![
                    cli_usage_bucket("gemini-weekly", "weekly", 0.70188, "2026-12-03T07:09:10Z"),
                    cli_usage_bucket("gemini-5h", "5h", 0.83749, "2026-11-26T17:09:10Z"),
                ],
            ),
            cli_usage_group(
                "Claude and GPT models",
                Some("Claude Opus 5.5, GPT-OSS 120B"),
                vec![
                    cli_usage_bucket("3p-weekly", "weekly", 1.0, "1970-01-01T00:00:00Z"),
                    cli_usage_bucket("3p-5h", "5h", 1.0, "1970-01-01T00:00:00Z"),
                ],
            ),
        ],
        None,
    );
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
    let latest_end = windows.iter().map(|s| s.end_ms).max().unwrap();
    assert_eq!(local_windows(&usage, earliest).len(), windows.len());
    let clamped = local_windows(&usage, latest + 1);
    assert_eq!(
        clamped.len(),
        windows.len(),
        "跨换号未过期窗口应保留并钳位扫描下界"
    );
    assert!(
        clamped
            .iter()
            .all(|w| w.scan_start_ms == latest + 1 && w.start_ms <= latest),
        "跨换号窗口的 scan_start_ms 必须钳位到 changed_at，同时保留完整 start_ms"
    );
    assert!(
        local_windows(&usage, latest_end).is_empty(),
        "在换号前已结束的旧窗口必须过滤"
    );
}

#[test]
fn clamped_scan_start_excludes_pre_switch_calls_and_counts_post_switch_calls() {
    let dir = tempfile::tempdir().unwrap();
    let gemini = dir.path().join(".gemini");
    let now = now_ms();
    let end_ms = now + 2 * 3600 * 1000;
    let full_start = end_ms - 5 * 3600 * 1000;
    let switch_at = now - 30 * 60 * 1000;
    let pre_switch_ts = ts_offset_rfc3339(switch_at, -10 * 60 * 1000);
    let post_switch_ts = ts_offset_rfc3339(switch_at, 5 * 60 * 1000);
    let line_old = json!({
        "type": "PLANNER_RESPONSE",
        "step_index": 1,
        "created_at": pre_switch_ts,
        "model": "gemini-2.5-pro",
        "input_tokens": 9000,
        "output_tokens": 1000
    })
    .to_string();
    let line_new = json!({
        "type": "PLANNER_RESPONSE",
        "step_index": 2,
        "created_at": post_switch_ts,
        "model": "gemini-2.5-pro",
        "input_tokens": 300,
        "output_tokens": 200
    })
    .to_string();
    write_transcript_lines(
        &gemini,
        "antigravity",
        "conv-switch",
        &[&line_old, &line_new],
    );
    let spec = ActiveWindowSpec {
        group_id: "gemini".into(),
        window_key: "fiveHour".into(),
        start_ms: full_start,
        end_ms,
        scan_start_ms: switch_at,
    };
    let metrics = scan_local_transcript_windows(&gemini, &[spec], &json!({}), now);
    let bucket = &metrics["gemini:fiveHour"];
    assert_eq!(bucket["windowStartMs"].as_u64(), Some(full_start));
    assert_eq!(bucket["windowEndMs"].as_u64(), Some(end_ms));
    assert_eq!(
        bucket["usedTokens"].as_u64(),
        Some(500),
        "跨换号窗口只能累计换号后的 500 token，绝不能混入换号前的 10000 token"
    );
}

#[test]
fn scans_local_transcript_windows_by_group_and_normalized_model_pricing() {
    let dir = tempfile::tempdir().unwrap();
    let gemini = dir.path().join(".gemini");
    write_transcript_lines(
        &gemini,
        "antigravity",
        "sess-1",
        &[
            r#"{"type":"PLANNER_RESPONSE","created_at":"2026-11-26T14:00:00Z","model":"gemini-2.5-pro-high","input_tokens":1000,"cache_read_tokens":4000,"output_tokens":500,"content":"ok"}"#,
            r#"{"type":"PLANNER_RESPONSE","created_at":"2026-11-26T14:10:00Z","model":"claude-sonnet-4-5-high","input_tokens":2000,"cache_read_tokens":0,"output_tokens":300,"content":"hi"}"#,
            r#"{"type":"PLANNER_RESPONSE","created_at":"2026-11-26T14:20:00Z","model":"gemini-4-neon-xhigh","input_tokens":1000,"cache_read_tokens":4000,"output_tokens":500,"content":"ok"}"#,
            // 2026-12-03 实测：子代理调用 `gemini-4-hydrogen-tiered-high` 应按基础型号计价。
            r#"{"type":"PLANNER_RESPONSE","created_at":"2026-11-26T14:30:00Z","model":"gemini-4-hydrogen-tiered-high","input_tokens":2000,"cache_read_tokens":8000,"output_tokens":300,"content":"sub"}"#,
        ],
    );
    let end_ms = rfc3339_ms("2026-11-26T17:00:00Z");
    let now = rfc3339_ms("2026-11-26T15:00:00Z");
    let specs = vec![
        five_hour_spec("gemini", end_ms),
        five_hour_spec("thirdParty", end_ms),
    ];
    let prices = json!({
        "gemini-2.5-pro": {
            "input_cost_per_token": 0.00000125,
            "cache_read_input_token_cost": 0.0000003125,
            "output_cost_per_token": 0.00001
        },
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
    let gemini_window = &metrics["gemini:fiveHour"];
    assert_eq!(gemini_window["usedTokens"], 21_300);
    let expected_cost = 1000.0 * 0.00000125
        + 4000.0 * 0.0000003125
        + 500.0 * 0.00001
        + 1000.0 * 3e-6
        + 4000.0 * 3e-7
        + 500.0 * 1.5e-5
        + 2000.0 * 1.5e-6
        + 8000.0 * 7.5e-8
        + 300.0 * 7.5e-6;
    let actual_cost = gemini_window["usedCostUsd"]
        .as_f64()
        .expect("已知基础型号价格时应计算费用");
    assert!(
        (actual_cost - expected_cost).abs() < 1e-12,
        "{gemini_window}"
    );
    assert_eq!(metrics["thirdParty:fiveHour"]["usedTokens"], 2300);
    assert!(
        metrics["thirdParty:fiveHour"].get("usedCostUsd").is_none(),
        "缺少公开模型价格时保留真实 Token 统计且不伪造金额"
    );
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
    let fresh_usage = gemini_usage_snapshot(now_ms(), None, 10.0, Value::Null, 5.0, Value::Null);
    publish_and_cache_usage(&service, &cfg, &initial.scope, fresh_usage).await;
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
    insert_usage_cache(
        &service,
        &cfg,
        &initial.scope,
        Some(Instant::now() - FAILURE_RETRY - Duration::from_secs(1)),
        None,
        crate::cache::failure("query_failed", "tui timeout"),
    )
    .await;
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
    let (dir, cfg, service) = open_local_agy_test("missing-agy-for-test.exe");
    let root = dir.path();
    let set_user = |who: &str| write_app_storage_user(root, who);
    let binding = crate::quota_snapshot::binding("antigravity", &cfg);

    // 1. 账号 A 登录并写入 SQLite 持久化完整额度快照。
    set_user("alice@example.test");
    let id_a = service.quota_identity(&cfg).await;
    let id_a = confirm_identity(
        &service,
        &cfg,
        &id_a.scope,
        Some("alice@example.test"),
        Some("Google AI Pro"),
        false,
    )
    .await;
    let scope_a = id_a.scope.clone();
    let old_changed_at_a = id_a.changed_at;
    let snap_a = gemini_usage_snapshot(now_ms(), None, 20.0, Value::Null, 10.0, Value::Null);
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
    let id_b = confirm_identity(
        &service,
        &cfg,
        &id_b.scope,
        Some("bob@example.test"),
        Some("Google AI Ultra"),
        false,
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
    // 跨越切换时刻的未过期 5h 窗口保留完整 windowStartMs，但 scan_start_ms 必须钳位至 back_to_a.changed_at，隔离切回前账号 B 的本地转录。
    let cross_window_end = ts_offset_rfc3339(back_to_a.changed_at, 4 * 3600 * 1000);
    let cross_usage = gemini_usage_snapshot(
        back_to_a.changed_at,
        None,
        30.0,
        json!(cross_window_end),
        10.0,
        Value::Null,
    );
    let clamped_windows = local_windows(&cross_usage, back_to_a.changed_at);
    assert_eq!(
        clamped_windows.len(),
        1,
        "跨越切回时刻的未过期窗口应保留并钳位扫描下界"
    );
    assert_eq!(clamped_windows[0].scan_start_ms, back_to_a.changed_at);
    assert!(clamped_windows[0].start_ms < back_to_a.changed_at);

    // 4. 账号 A 显式登出：登出态对外必须立刻隐藏旧额度（新临时 scope 返回 Null），
    //    同时在 SQLite 中保留账号 A（供同邮箱掉线重登恢复预测）与账号 B 的历史快照，
    //    且重登同一邮箱 A 恢复原 scope 与 changed_at。
    let prev_changed_at_a = back_to_a.changed_at;
    let logged_out = confirm_identity(&service, &cfg, &back_to_a.scope, None, None, true).await;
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
    let relogin_same = confirm_identity(
        &service,
        &cfg,
        &logged_out.scope,
        Some("alice@example.test"),
        Some("Google AI Pro"),
        false,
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
    let (dir, cfg, service) = open_local_agy_test("missing-agy-for-local-cache-test.exe");
    let root = dir.path();
    let mut owner = service.quota_identity(&cfg).await;
    let now = now_ms();
    owner.changed_at = now.saturating_sub(8 * 24 * 60 * 60 * 1000);
    let five_expired = ts_offset_rfc3339(now, -60_000);
    let seven_active = ts_offset_rfc3339(now, 3 * 24 * 60 * 60 * 1000);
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
    write_app_storage_user(root, "fallback@example.test");
    let cli = write_fake_agy_cmd(
        root,
        FakeAgyCmdOpts {
            acp_log_line: Some(">>\"%~dp0acusage-calls.txt\" echo acp"),
            usage_handler: FakeUsageHandler::Script {
                log_line: ">>\"%~dp0usage-calls.txt\" echo %~1 %~2 %AGY_CLI_DISABLE_AUTO_UPDATE%",
            },
            tui_log_line: Some(">>\"%~dp0tui-starts.txt\" echo %AGY_CLI_DISABLE_AUTO_UPDATE%"),
            tui_script: "fake-tui.ps1",
        },
    );
    write_fake_acp_fixed(root, "g1-pro", "Google AI Pro");
    write_fake_usage_script(
        root,
        r#"if ($mode -eq 'fail') {
  [Console]::Error.WriteLine('temporary print failure')
  exit 1
}
if ($mode -eq 'unauth') {
  [Console]::Out.WriteLine('{"status":"ERROR","error":{"code":401,"status":"UNAUTHENTICATED"}}')
  exit 1
}"#,
    );
    write_fake_tui_script(
        root,
        "fake-tui.ps1",
        r#"  $mode = ([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'tui-mode.txt'))).Trim()
  if ($mode -eq 'error') { [Console]::WriteLine('Statusline Error'); return }
  $email = if ($mode -eq 'unauth') { '' } else { 'fallback@example.test' }
  $quota = if ($mode -eq 'incomplete') {
    @{ 'ai-credits' = @{ remaining_amount = 42 } }
  } else {
    @{
      'gemini-5h' = @{ remaining_fraction = 0.6; reset_time = '1970-01-01T00:00:00Z' }
      'gemini-weekly' = @{ remaining_fraction = 0.5; reset_time = '1970-01-01T00:00:00Z' }
    }
  }
  $data = @{ email = $email; agent_state = 'idle'; conversation_id = ''; quota = $quota }"#,
        120,
        false,
    );

    let now_utc = chrono::Utc::now();
    let p_valid = cli_usage_doc(
        vec![
            cli_usage_group(
                "Gemini Models",
                None,
                vec![
                    cli_usage_bucket(
                        "gemini-5h",
                        "5h",
                        0.72,
                        &future_rfc3339(now_utc, chrono::Duration::hours(3)),
                    ),
                    cli_usage_bucket(
                        "gemini-weekly",
                        "weekly",
                        0.65,
                        &future_rfc3339(now_utc, chrono::Duration::days(5)),
                    ),
                ],
            ),
            cli_usage_group(
                "Claude and GPT models",
                None,
                vec![
                    cli_usage_bucket(
                        "3p-5h",
                        "5h",
                        0.9,
                        &future_rfc3339(now_utc, chrono::Duration::hours(2)),
                    ),
                    cli_usage_bucket(
                        "3p-weekly",
                        "weekly",
                        0.8,
                        &future_rfc3339(now_utc, chrono::Duration::days(4)),
                    ),
                ],
            ),
        ],
        Some(""),
    );
    std::fs::write(root.join("usage-reply.json"), p_valid.to_string()).unwrap();
    let set_tui = |m: &str| std::fs::write(root.join("tui-mode.txt"), m).unwrap();
    let set_p = |m: &str| std::fs::write(root.join("usage-mode.txt"), m).unwrap();
    let lines = |name: &str| read_trimmed_lines(root, name);

    let cfg = local_cfg(cli.to_string_lossy().into_owned());
    let service = Antigravity::open_for_test(root).unwrap();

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
    assert_five_hour_pct(&first, 28.0);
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

    // 1b. TUI 返回不完整额度（仅有非 5h/7d 的 ai-credits、无合法窗口分组）时，同样回退 `agy usage --json` 兜底成功。
    set_tui("incomplete");
    set_p("ok");
    let incomplete_fallback = expire_and_refresh_usage(&service, &cfg, 100).await;
    assert_eq!(incomplete_fallback["refreshing"], false);
    assert!(
        incomplete_fallback["cacheStatus"]["error"].is_null(),
        "TUI 额度不完整兜底成功后不应残留错误: {incomplete_fallback}"
    );
    assert_five_hour_pct(&incomplete_fallback, 28.0);
    assert_eq!(
        incomplete_fallback["usage"]["accountEmail"],
        "fallback@example.test"
    );
    assert_eq!(
        incomplete_fallback["usage"]["subscriptionType"],
        "Google AI Pro"
    );
    assert_eq!(
        lines("tui-starts.txt").len(),
        2,
        "incomplete 分支必须实际启动 TUI"
    );
    assert_eq!(
        lines("usage-calls.txt").len(),
        2,
        "TUI 额度不完整时必须回退触发 `agy usage --json`"
    );
    // TUI incomplete 响应已顺带写入邮箱确认时间；重置 native_at 以保留步骤 2 对“尚未确认邮箱时优先走 TUI”的验证。
    service
        .quota_identities
        .lock()
        .await
        .get_mut(&cfg.instance_id())
        .expect("测试实例身份应存在")
        .set_native_at_for_test(0);

    // 2. TUI 恢复正常后，因尚未确认原生邮箱（native_at=0），本次先走 TUI 确认邮箱并落盘 native_at。
    set_tui("ok");
    let via_tui = expire_and_refresh_usage(&service, &cfg, 100).await;
    assert!(via_tui["cacheStatus"]["error"].is_null());
    assert_five_hour_pct(&via_tui, 40.0);
    assert_eq!(
        lines("usage-calls.txt").len(),
        2,
        "首次确认邮箱阶段 TUI 正常时不调用 usage 兜底"
    );

    // 3. 邮箱已确认后，稳态到期刷新升级为直接走 `agy usage --json` 主通道（不触发 TUI）。
    set_tui("error");
    set_p("ok");
    let via_cli_primary = expire_and_refresh_usage(&service, &cfg, 100).await;
    assert!(
        via_cli_primary["cacheStatus"]["error"].is_null(),
        "稳态 usage 主通道应成功: {via_cli_primary}"
    );
    assert_five_hour_pct(&via_cli_primary, 28.0);
    assert_eq!(
        lines("usage-calls.txt").len(),
        3,
        "邮箱确认后应直接走 usage 主通道"
    );

    // 4. 稳态 usage 主通道失败（非 401）时，自动回退 TUI；若 TUI 也失败，合并报错并带出脱敏 stderr 摘要。
    set_tui("error");
    set_p("fail");
    let both_failed = expire_and_refresh_usage(&service, &cfg, 100).await;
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
    assert_eq!(lines("usage-calls.txt").len(), 4);

    // 5. 稳态 usage 主通道明确返回 401 未登录时，立即进入 unauthenticated 并清空快照，不回退 TUI。
    set_tui("ok");
    set_p("unauth");
    let unauth = expire_and_refresh_usage(&service, &cfg, 100).await;
    assert_eq!(unauth["cacheStatus"]["error"]["kind"], "unauthenticated");
    assert!(unauth["usage"].is_null());
    assert_eq!(
        lines("usage-calls.txt").len(),
        5,
        "usage 主通道已明确 401 时不得再回退 TUI"
    );

    // 6. 登出态重探在支持 `agy usage` 时先走秒级 CLI 探活，CLI 返回 401 时立即结束不拉起 30s TUI；
    //    当 CLI 已恢复成功但 TUI 补邮箱仍返回 401 时，同样严格标记 unauthenticated 不吞掉 401。
    set_tui("unauth");
    set_p("ok");
    let tui_unauth = expire_and_refresh_usage(&service, &cfg, 100).await;
    assert_eq!(
        tui_unauth["cacheStatus"]["error"]["kind"],
        "unauthenticated"
    );
    assert!(tui_unauth["usage"].is_null());
    assert_eq!(
        lines("usage-calls.txt").len(),
        6,
        "登出态经 CLI 探活后若 TUI 返回 401 须严格标记 unauthenticated"
    );

    service.release().await;
}

#[cfg(windows)]
#[tokio::test]
async fn quota_cli_unsupported_falls_back_to_tui_and_caches_until_version_invalidated() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write_app_storage_user(root, "legacy@example.test");
    let cli = write_fake_agy_cmd(
        root,
        FakeAgyCmdOpts {
            acp_log_line: None,
            usage_handler: FakeUsageHandler::Script {
                log_line: ">>\"%~dp0usage-calls.txt\" echo usage",
            },
            tui_log_line: None,
            tui_script: "fake-tui.ps1",
        },
    );
    write_fake_acp_fixed(root, "g1-pro", "Google AI Pro");
    write_fake_usage_script(
        root,
        r#"if ($mode -eq 'unsupported') {
  [Console]::Error.WriteLine('Error: unexpected argument "usage" found')
  exit 2
}"#,
    );
    write_fake_tui_script(
        root,
        "fake-tui.ps1",
        &fixed_tui_publish_body("legacy@example.test", 0.6, 0.5),
        120,
        false,
    );
    let now_utc = chrono::Utc::now();
    let usage_doc = cli_usage_doc(
        vec![cli_usage_group(
            "Gemini Models",
            None,
            vec![
                cli_usage_bucket(
                    "gemini-5h",
                    "5h",
                    0.85,
                    &future_rfc3339(now_utc, chrono::Duration::hours(3)),
                ),
                cli_usage_bucket(
                    "gemini-weekly",
                    "weekly",
                    0.75,
                    &future_rfc3339(now_utc, chrono::Duration::days(5)),
                ),
            ],
        )],
        Some(""),
    );
    std::fs::write(root.join("usage-reply.json"), usage_doc.to_string()).unwrap();
    std::fs::write(root.join("usage-mode.txt"), "unsupported").unwrap();

    let cfg = local_cfg(cli.to_string_lossy().into_owned());
    let service = Antigravity::open_for_test(root).unwrap();
    let usage_calls = || count_file_lines(root, "usage-calls.txt");

    // 1. 首次走 TUI 确认邮箱（40% 已用）。
    let first = service
        .subscription_usage(cfg.clone(), true, false, false)
        .await
        .unwrap();
    assert_five_hour_pct(&first, 40.0);
    assert_eq!(usage_calls(), 0);

    // 2. 第二次尝试 usage 主通道，遇到旧版 `unexpected argument "usage"` 自动回退 TUI 并缓存不支持标记。
    let second = expire_and_refresh_usage(&service, &cfg, 100).await;
    assert!(second["cacheStatus"]["error"].is_null());
    assert_eq!(usage_calls(), 1);

    // 3. 第三次到期刷新不再浪费冷启 `agy usage`，直接走 TUI。
    let third = expire_and_refresh_usage(&service, &cfg, 100).await;
    assert!(third["cacheStatus"]["error"].is_null());
    assert_eq!(
        usage_calls(),
        1,
        "已标记旧版不支持时不应重复调用 `agy usage`"
    );

    // 4. 模拟 `agy update` 升级后失效版本缓存，再次刷新重新切回 `agy usage --json` 主通道（15% 已用）。
    std::fs::write(root.join("usage-mode.txt"), "ok").unwrap();
    service.invalidate_version_caches(&cfg.instance_id()).await;
    let fourth = expire_and_refresh_usage(&service, &cfg, 100).await;
    assert!(fourth["cacheStatus"]["error"].is_null());
    assert_five_hour_pct(&fourth, 15.0);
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
    let switched_windows = local_windows(&usage, switched.changed_at);
    assert_eq!(switched_windows.len(), 2);
    assert!(
        switched_windows
            .iter()
            .all(|w| w.scan_start_ms == switched.changed_at && w.start_ms < switched.changed_at)
    );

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
    let end_ms = rfc3339_ms("2026-11-26T17:00:00Z");
    let now = rfc3339_ms("2026-11-26T15:00:00Z");
    let specs = vec![
        five_hour_spec("gemini", end_ms),
        five_hour_spec("thirdParty", end_ms),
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
    let stale_path = write_transcript_lines(
        &gemini,
        "antigravity",
        "sess-dup",
        &[r#"{"type":"USER_INPUT","step_index":0,"content":"old"}"#],
    );
    set_file_mtime_ms(&stale_path, now - 3_600_000);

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
    let cli_path = write_transcript_lines(&gemini, "antigravity-cli", "sess-dup", &cli_rows);
    set_file_mtime_ms(&cli_path, now);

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
    let bad_old_path = write_transcript_lines(
        &gemini,
        "antigravity-cli",
        "sess-old-bad",
        &[r#"{"type":"PLANNER_RESPONSE", corrupted"#],
    );
    // 坏文件 mtime 设为 2 天前（在 7d 窗口内、早于 5h 窗口起点）
    let two_days_ago = now - 2 * 24 * 3600 * 1000;
    set_file_mtime_ms(&bad_old_path, two_days_ago);
    let seven_end = end_ms + 3 * 24 * 3600 * 1000;
    let specs_both = vec![
        five_hour_spec("gemini", end_ms),
        ActiveWindowSpec {
            group_id: "gemini".into(),
            window_key: "sevenDay".into(),
            start_ms: seven_end - 7 * 24 * 3600 * 1000,
            end_ms: seven_end,
            scan_start_ms: seven_end - 7 * 24 * 3600 * 1000,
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
    set_file_mtime_ms(&cli_path, now);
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
    let five_reset = ts_offset_rfc3339(now, 2 * 3600 * 1000);
    let seven_reset = ts_offset_rfc3339(now, 4 * 24 * 3600 * 1000);
    let usage = json!({
        "groups": [{
            "id": "gemini",
            "fiveHour": {"usedPercentage": 10.0, "resetsAt": five_reset},
            "sevenDay": {"usedPercentage": 25.0, "resetsAt": seven_reset}
        }]
    });

    // 1. 存量旧库唯一 WSL 活跃档案（desktop=null、无 changedReason、changedAt>0）：冷启动加载时自动归零并持久化。
    let legacy_dir = tempfile::tempdir().unwrap();
    let wsl_cfg = wsl_claude_us_cfg();
    seed_active_email_profile(
        legacy_dir.path(),
        &wsl_cfg,
        "only@example.test",
        "Ultra",
        "Google AI Ultra",
        legacy_changed_at,
        "legacy-wsl-scope-1",
        legacy_changed_at,
        None,
    );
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
    let switched = confirm_identity(
        &legacy_service,
        &wsl_cfg,
        &healed.scope,
        Some("second@example.test"),
        Some("Google AI Ultra"),
        false,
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

    let logged_out =
        confirm_identity(&legacy_service, &wsl_cfg, &switched.scope, None, None, true).await;
    assert!(logged_out.signed_out);
    assert_eq!(
        logged_out.changed_reason,
        Some(super::super::quota_identity::ChangedReason::Logout)
    );
    let relogin_same = confirm_identity(
        &legacy_service,
        &wsl_cfg,
        &logged_out.scope,
        Some("second@example.test"),
        Some("Google AI Ultra"),
        false,
    )
    .await;
    assert!(!relogin_same.signed_out);
    assert_eq!(relogin_same.scope, switched.scope);
    assert_eq!(relogin_same.changed_at, switched.changed_at);
    assert_eq!(
        relogin_same.changed_reason,
        Some(super::super::quota_identity::ChangedReason::Switch)
    );
    let logged_out_2 = confirm_identity(
        &legacy_service,
        &wsl_cfg,
        &relogin_same.scope,
        None,
        None,
        true,
    )
    .await;
    assert!(logged_out_2.signed_out);
    let relogin_diff = confirm_identity(
        &legacy_service,
        &wsl_cfg,
        &logged_out_2.scope,
        Some("third@example.test"),
        Some("Google AI Ultra"),
        false,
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
    seed_active_email_profile(
        multi_dir.path(),
        &wsl_cfg,
        "old@example.test",
        "Pro",
        "Google AI Pro",
        legacy_changed_at.saturating_sub(3600_000),
        "legacy-multi-1",
        0,
        None,
    );
    seed_active_email_profile(
        multi_dir.path(),
        &wsl_cfg,
        "new@example.test",
        "Ultra",
        "Google AI Ultra",
        legacy_changed_at,
        "legacy-multi-2",
        legacy_changed_at,
        None,
    );
    let multi_service = Antigravity::open_for_test(multi_dir.path()).unwrap();
    let kept_multi = multi_service.quota_identity(&wsl_cfg).await;
    assert_eq!(
        kept_multi.changed_at, legacy_changed_at,
        "存在多账号历史档案时必须保留旧 changedAt，严禁削弱跨账号隔离"
    );
    multi_service.release().await;

    // 4. 即使仅有单一档案，只要携带显式 changedReason（如 logout），重启后绝不得归零。
    let logout_dir = tempfile::tempdir().unwrap();
    seed_active_email_profile(
        logout_dir.path(),
        &wsl_cfg,
        "relogin@example.test",
        "Ultra",
        "Google AI Ultra",
        legacy_changed_at,
        "single-logout-scope",
        legacy_changed_at,
        Some("logout"),
    );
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
    let old_logout_at = now.saturating_sub(24 * 3600 * 1000);
    seed_account_profile(
        legacy_signed_out_dir.path(),
        &wsl_cfg,
        SeedAccountProfile {
            scope_suffix: "email:only@example.test",
            email: None,
            plan: None,
            subscription_type: None,
            status: "signed_out",
            observed_at: old_logout_at,
            rpc_verified_at: 0,
            last_used_at: old_logout_at,
            desktop: None,
            meta_scope: "legacy-so-scope",
            native_at: 0,
            tier_at: 0,
            changed_at: old_logout_at,
            changed_reason: None,
        },
    );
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
    let so_recovered = confirm_identity(
        &so_service,
        &wsl_cfg,
        &so_loaded.scope,
        None,
        Some("Google AI Ultra"),
        false,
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
    let so_confirmed = confirm_identity(
        &so_service,
        &wsl_cfg,
        &so_recovered.scope,
        Some("only@example.test"),
        None,
        false,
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
    let (_dir, gemini, cfg, service, owner) =
        open_wsl_claude_us_owner("gemini-root", "wsl@example.test").await;
    let conv_id = "0ca20056-4ad5-4157-b61e-f47ca84d9cd4";
    assert_eq!(owner.changed_at, 0);

    let now = now_ms();
    let step_ts = ts_offset_rfc3339(now, -60_000);
    let five_reset = ts_offset_rfc3339(now, 4 * 3600 * 1000);
    let seven_reset = ts_offset_rfc3339(now, 6 * 24 * 3600 * 1000);
    let step1_line = format!(
        r#"{{"type":"PLANNER_RESPONSE","step_index":1,"status":"DONE","created_at":"{step_ts}","model":"gemini-4-neon-xhigh","input_tokens":49000,"cache_read_tokens":0,"output_tokens":1000}}"#
    );
    let transcript = write_transcript_lines(&gemini, "antigravity-cli", conv_id, &[&step1_line]);

    let binding = crate::quota_snapshot::binding("antigravity", &cfg);
    let instance = cfg.instance_id();

    // 1. 后台官方刷新在途（持锁模拟 refreshing=true）且现有快照为陈旧百分比 0.05%：
    //    展开弹层（include_local=true）不得用新转录 50,000 去除以旧 0.05% 污染 lastForecast，也不得写本地 60s 缓存。
    let stale_obs = now.saturating_sub(180_000);
    let stale_usage = gemini_usage_snapshot(
        stale_obs,
        Some(false),
        0.05,
        json!(five_reset),
        0.50,
        json!(seven_reset),
    );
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
    let fresh_usage_1 = gemini_usage_snapshot(
        fresh_obs_1,
        Some(false),
        1.0,
        json!(five_reset),
        1.5,
        json!(seven_reset),
    );
    publish_and_cache_usage(&service, &cfg, &owner.scope, fresh_usage_1).await;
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
    let fresh_usage_2 = gemini_usage_snapshot(
        fresh_obs_2,
        Some(false),
        2.0,
        json!(five_reset),
        2.5,
        json!(seven_reset),
    );
    publish_and_cache_usage(&service, &cfg, &owner.scope, fresh_usage_2).await;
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
    let (_dir, gemini, cfg, service, owner) =
        open_wsl_claude_us_owner("wsl-gemini-transient", "wsl@example.test").await;
    let now = now_ms();
    let five_reset = ts_offset_rfc3339(now, 4 * 3600 * 1000);
    let usage = gemini_usage_snapshot(now, Some(false), 5.0, json!(five_reset), 5.0, Value::Null);
    let instance = cfg.instance_id();
    publish_and_cache_usage(&service, &cfg, &owner.scope, usage).await;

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
    let step_ts = ts_offset_rfc3339(now, -30_000);
    let line = format!(
        r#"{{"type":"PLANNER_RESPONSE","step_index":1,"status":"DONE","created_at":"{step_ts}","model":"gemini-4-neon-xhigh","input_tokens":12000,"cache_read_tokens":0,"output_tokens":345}}"#
    );
    write_transcript_lines(
        &gemini,
        "antigravity-cli",
        "0ca20056-4ad5-4157-b61e-f47ca84d9cd4",
        &[&line],
    );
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
    let (_tmp, config, service) = open_local_agy_test("agy.exe");
    let initial = service.quota_identity(&config).await;
    // 进入无邮箱待定态（模拟登出或 WSL 尚未确认邮箱态）
    let pending = confirm_identity(&service, &config, &initial.scope, None, None, true).await;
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
    let (_tmp, config, service) = open_local_agy_test("agy.exe");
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
            cli_incomplete_tui_fallback_at: None,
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
    let (_tmp, config, service) = open_local_agy_test("agy.exe");
    let initial = service.quota_identity(&config).await;
    let signed_out = confirm_identity(&service, &config, &initial.scope, None, None, true).await;
    assert!(signed_out.signed_out);
    let old_scope = signed_out.scope.clone();

    // 终端登录后 ACP 先以无邮箱 + tier 恢复登录态：必须轮转 scope。
    let recovered = confirm_identity(
        &service,
        &config,
        &old_scope,
        None,
        Some("Google AI Pro"),
        false,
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
    let config = wsl_cfg("wsl-cc-us", "junes", "/home/junes/.local/bin/agy");
    let initial = service.quota_identity(&config).await;
    let a1 = confirm_identity(
        &service,
        &config,
        &initial.scope,
        Some("a@example.com"),
        Some("Google AI Pro"),
        false,
    )
    .await;
    let b = confirm_identity(
        &service,
        &config,
        &a1.scope,
        Some("b@example.com"),
        Some("Google AI Ultra"),
        false,
    )
    .await;
    assert_ne!(b.scope, a1.scope);
    let a2 = confirm_identity(
        &service,
        &config,
        &b.scope,
        Some("a@example.com"),
        Some("Google AI Pro"),
        false,
    )
    .await;
    assert_eq!(
        a2.scope, a1.scope,
        "WSL/纯 CLI 切回历史账号 A 应恢复原 scope 保留历史额度绑定"
    );
}

#[tokio::test]
async fn unattributed_tier_change_does_not_pollute_existing_account_archive() {
    let (_tmp, config, service) = open_local_agy_test("agy.exe");
    let initial = service.quota_identity(&config).await;
    let acct_a = confirm_identity(
        &service,
        &config,
        &initial.scope,
        Some("a@example.com"),
        Some("Google AI Pro"),
        false,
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
    let (_tmp, config, service) = open_local_agy_test("agy.exe");
    let initial = service.quota_identity(&config).await;
    assert!(initial.email_stale_for(MANUAL_EMAIL_REVALIDATE_MS));

    let confirmed = confirm_identity(
        &service,
        &config,
        &initial.scope,
        Some("user@example.com"),
        Some("Google AI Pro"),
        false,
    )
    .await;
    assert!(!confirmed.email_stale_for(MANUAL_EMAIL_REVALIDATE_MS));
    assert!(confirmed.email_stale_for(0));
}

#[tokio::test]
async fn same_email_relogin_via_unattributed_recovery_and_restart_restores_scope_forecast_and_changed_at()
 {
    let dir = tempfile::tempdir().unwrap();
    let cfg = wsl_cfg("Ubuntu", "tester", "/usr/local/bin/agy");
    let binding = crate::quota_snapshot::binding("antigravity", &cfg);
    let now = now_ms();
    let five_reset = ts_offset_rfc3339(now, 4 * 3600 * 1000);
    let seven_reset = ts_offset_rfc3339(now, 6 * 24 * 3600 * 1000);

    let service = Antigravity::open_for_test(dir.path()).unwrap();
    let init = service.quota_identity(&cfg).await;
    let alice = confirm_identity(
        &service,
        &cfg,
        &init.scope,
        Some("alice@example.test"),
        Some("Google AI Ultra"),
        false,
    )
    .await;
    assert_eq!(alice.changed_at, 0);
    let mut snap = gemini_usage_snapshot(
        now,
        Some(false),
        10.0,
        json!(five_reset),
        2.0,
        json!(seven_reset),
    );
    snap["groups"][0]["fiveHour"]["lastForecast"] = json!({
        "source": "antigravity-local-journal",
        "tokens": 50_000_000.0,
        "costUsd": 120.0,
        "observedAtMs": now
    });
    service
        .quota_snapshots
        .publish(&binding, &alice.scope, &snap, false);

    // 显式登出后对外清空快照，但保留 SQLite 原 scope 快照与 signedOutOrigin 锚点（跨重启持久）。
    let logged_out = confirm_identity(&service, &cfg, &alice.scope, None, None, true).await;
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
    let pending = confirm_identity(
        &restarted,
        &cfg,
        &loaded.scope,
        None,
        Some("Google AI Ultra"),
        false,
    )
    .await;
    assert!(!pending.signed_out);
    assert!(pending.email.is_none());
    assert_ne!(pending.scope, loaded.scope);
    assert_ne!(pending.scope, alice.scope);
    assert!(pending.changed_at > 0);

    // 随后 TUI 确认仍是同一邮箱 alice@example.test：恢复原 scope、changed_at、lastForecast 与已获取的 tier。
    let restored = confirm_identity(
        &restarted,
        &cfg,
        &pending.scope,
        Some("alice@example.test"),
        None,
        false,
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
    let (_dir, gemini, cfg, service, owner) =
        open_wsl_claude_us_owner("gemini-root", "fresh@example.test").await;
    let conv_id = "1ca20056-4ad5-4157-b61e-f47ca84d9cd4";
    let now = now_ms();
    let step_ts = ts_offset_rfc3339(now, -60_000);
    let five_reset = ts_offset_rfc3339(now, 4 * 3600 * 1000);
    let seven_reset = ts_offset_rfc3339(now, 6 * 24 * 3600 * 1000);
    let line = json!({
        "type": "PLANNER_RESPONSE",
        "step_index": 1,
        "status": "DONE",
        "created_at": step_ts,
        "model": "gemini-4-neon-high",
        "input_tokens": 90000,
        "cache_read_tokens": 0,
        "output_tokens": 10000
    })
    .to_string();
    write_transcript_lines(&gemini, "antigravity-cli", conv_id, &[&line]);
    let instance = cfg.instance_id();
    // 人为把 nativeAt 设为 10 分钟前，使主动点击弹层满足方案 C（force_tui_email = true）。
    if let Some(id) = service.quota_identities.lock().await.get_mut(&instance) {
        id.set_native_at_for_test(now.saturating_sub(10 * 60 * 1000));
    }
    let fresh_usage = gemini_usage_snapshot(
        now.saturating_sub(5_000),
        Some(false),
        2.0,
        json!(five_reset),
        1.0,
        json!(seven_reset),
    );
    publish_and_cache_usage(&service, &cfg, &owner.scope, fresh_usage).await;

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

#[tokio::test]
async fn remember_quota_login_with_email_atomically_persists_email_and_tier() {
    let (_tmp, config, service) = open_local_agy_test("agy.exe");
    let initial = service.quota_identity(&config).await;
    let alice = confirm_identity(
        &service,
        &config,
        &initial.scope,
        Some("alice@example.test"),
        Some("Google AI Pro"),
        false,
    )
    .await;
    let logged_out = confirm_identity(&service, &config, &alice.scope, None, None, true).await;
    assert!(logged_out.signed_out);

    let client = crate::antigravity::acp::AcpClient::test_closed_writer();
    let tier = json!({ "name": "Google AI Ultra", "id": "g1-ultra-tier" });
    service
        .remember_quota_login_with_email(
            &config,
            &logged_out.scope,
            &client,
            Some(&tier),
            Some("Alice@Example.Test"),
        )
        .await;

    let merged = service.quota_identity(&config).await;
    assert!(!merged.signed_out);
    assert_eq!(merged.scope, alice.scope, "同邮箱重登应无缝恢复原 scope");
    assert_eq!(merged.email.as_deref(), Some("alice@example.test"));
    assert_eq!(merged.tier(), Some("Google AI Ultra"));
    assert_eq!(
        crate::antigravity::quota_identity::format_account_profile(&merged),
        (
            Some("alice@example.test".to_owned()),
            Some("Ultra".to_owned())
        )
    );
    assert!(
        service
            .pending_quota_probes
            .lock()
            .unwrap()
            .get(&config.instance_id())
            .is_none(),
        "已提供 known_email 时不应误判缺邮箱而排队强探 TUI"
    );
    service.release().await;
}

#[cfg(windows)]
#[tokio::test]
async fn agy_019_idle_expired_and_single_window_groups_complete_via_cli_without_tui_fallback_and_hit_60s_cache()
 {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write_app_storage_user(root, "agy019@example.test");
    let cli = write_fake_agy_cmd(
        root,
        FakeAgyCmdOpts {
            acp_log_line: None,
            usage_handler: FakeUsageHandler::Script {
                log_line: ">>\"%~dp0usage-calls.txt\" echo usage",
            },
            tui_log_line: Some(">>\"%~dp0tui-starts.txt\" echo tui"),
            tui_script: "fake-tui.ps1",
        },
    );
    write_fake_acp_fixed(root, "g1-ultra", "Google AI Ultra");
    write_fake_usage_script(root, "");
    write_fake_tui_script(
        root,
        "fake-tui.ps1",
        &fixed_tui_publish_body("agy019@example.test", 0.9, 0.9),
        120,
        true,
    );

    let cfg = local_cfg(cli.to_string_lossy().into_owned());
    let service = Antigravity::open_for_test(root).unwrap();

    // 1. 首次走 TUI 确认邮箱并建立基线缓存（10% 已用）。
    let initial = service
        .subscription_usage(cfg.clone(), true, false, false)
        .await
        .unwrap();
    assert!(initial["cacheStatus"]["error"].is_null());
    assert_five_hour_pct(&initial, 10.0);
    let tui_starts_after_init = count_file_lines(root, "tui-starts.txt");
    let tui_calls_after_init = count_file_lines(root, "calls.txt");
    assert_eq!(tui_starts_after_init, 1);
    assert_eq!(tui_calls_after_init, 1);

    // 2. CLI 返回 3 个分组：2 个活跃分组更新百分比（35% 与 60%），1 个闲置单窗口分组 fiveHour.resetsAt 已过期。
    let now_utc = chrono::Utc::now();
    let expired_idle_reset = (now_utc - chrono::Duration::minutes(10))
        .to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    let three_groups = cli_usage_doc(
        vec![
            cli_usage_group(
                "Gemini Models",
                None,
                vec![
                    cli_usage_bucket(
                        "gemini-5h",
                        "5h",
                        0.65,
                        &future_rfc3339(now_utc, chrono::Duration::hours(3)),
                    ),
                    cli_usage_bucket(
                        "gemini-weekly",
                        "weekly",
                        0.80,
                        &future_rfc3339(now_utc, chrono::Duration::days(5)),
                    ),
                ],
            ),
            cli_usage_group(
                "Claude and GPT models",
                None,
                vec![
                    cli_usage_bucket(
                        "3p-5h",
                        "5h",
                        0.40,
                        &future_rfc3339(now_utc, chrono::Duration::hours(2)),
                    ),
                    cli_usage_bucket(
                        "3p-weekly",
                        "weekly",
                        0.55,
                        &future_rfc3339(now_utc, chrono::Duration::days(4)),
                    ),
                ],
            ),
            cli_usage_group(
                "Idle Single Window",
                None,
                vec![cli_usage_bucket("idle-5h", "5h", 1.0, &expired_idle_reset)],
            ),
        ],
        Some(""),
    );
    std::fs::write(root.join("usage-mode.txt"), "ok").unwrap();
    std::fs::write(root.join("usage-reply.json"), three_groups.to_string()).unwrap();

    let refreshed = expire_and_refresh_usage(&service, &cfg, 100).await;
    assert_eq!(refreshed["refreshing"], false);
    assert!(
        refreshed["cacheStatus"]["error"].is_null(),
        "含已到期闲置分组与单窗口分组的合法 CLI JSON 不得报 incomplete 错误: {refreshed}"
    );
    assert_five_hour_pct(&refreshed, 35.0);
    let groups = refreshed["usage"]["groups"].as_array().unwrap();
    assert_eq!(groups.len(), 3, "全部 3 个分组都应保留在发布快照中");
    let third_party = groups.iter().find(|g| g["id"] == "thirdParty").unwrap();
    assert!((third_party["fiveHour"]["usedPercentage"].as_f64().unwrap() - 60.0).abs() < 1e-6);
    assert_eq!(
        count_file_lines(root, "usage-calls.txt"),
        1,
        "应直接经 agy usage --json 主通道完成刷新"
    );
    assert_eq!(
        count_file_lines(root, "tui-starts.txt"),
        tui_starts_after_init,
        "含已到期闲置分组时 TUI 启动增量必须为 0"
    );
    assert_eq!(
        count_file_lines(root, "calls.txt"),
        tui_calls_after_init,
        "含已到期闲置分组时 TUI /usage 触发增量必须为 0"
    );

    // 3. 推进 16s（大于 15s FAILURE_RETRY 但小于 60s USAGE_REFRESH）：必须命中 60s 缓存，不再重探！
    set_usage_cache_checked(&service, &cfg, Instant::now() - Duration::from_secs(16)).await;
    let cached_after_16s = service
        .subscription_usage(cfg.clone(), true, false, false)
        .await
        .unwrap();
    assert_eq!(
        cached_after_16s["refreshing"], false,
        "已刷新后闲置分组仍携带旧 resetsAt，16s 后必须直接命中 60s 缓存而非触发 15s 循环: {cached_after_16s}"
    );
    assert_eq!(count_file_lines(root, "usage-calls.txt"), 1);
    assert_eq!(count_file_lines(root, "calls.txt"), tui_calls_after_init);
    assert!(
        cached_after_16s["cacheStatus"]["retryAfterMs"]
            .as_u64()
            .is_some_and(|ms| ms > 30_000 && ms <= 46_000),
        "retryAfterMs 应反映 60s 正常刷新周期而非 15s 短重试: {cached_after_16s}"
    );

    // 4. 模拟另一窗口刚刚跨过重置点（checked=20s前，resetsAt=2s前）：触发 1 次即时重探；
    //    重探完成后即便上游仍返回旧 resetsAt，16s 后立刻回到 60s 缓存命中。
    let just_crossed_reset = (chrono::Utc::now() - chrono::Duration::seconds(2))
        .to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    {
        let mut cache = service.quota_usage_cache.lock().await;
        let entry = cache.get_mut(&cfg.instance_id()).unwrap();
        entry.checked = Some(Instant::now() - Duration::from_secs(20));
        if let Some(retained) = entry.retained.as_mut() {
            retained["observedAtMs"] = json!(now_ms().saturating_sub(25_000));
            if let Some(arr) = retained["groups"].as_array_mut() {
                arr[2]["fiveHour"]["resetsAt"] = json!(just_crossed_reset);
            }
        }
    }
    let crossed_kick = service
        .subscription_usage(cfg.clone(), true, false, false)
        .await
        .unwrap();
    assert_eq!(
        crossed_kick["refreshing"], true,
        "首次跨过重置点必须触发 1 次即时重探"
    );
    let after_crossed = wait_usage_settled(&service, &cfg, 100).await;
    assert!(after_crossed["cacheStatus"]["error"].is_null());
    assert_eq!(count_file_lines(root, "usage-calls.txt"), 2);
    assert_eq!(count_file_lines(root, "calls.txt"), tui_calls_after_init);

    set_usage_cache_checked(&service, &cfg, Instant::now() - Duration::from_secs(16)).await;
    let steady_again = service
        .subscription_usage(cfg.clone(), true, false, false)
        .await
        .unwrap();
    assert_eq!(
        steady_again["refreshing"], false,
        "跨重置点单次重探后即使闲置分组仍返回旧 resetsAt，16s 后必须直接命中 60s 缓存"
    );
    assert_eq!(count_file_lines(root, "usage-calls.txt"), 2);
    assert_eq!(count_file_lines(root, "calls.txt"), tui_calls_after_init);

    // 5. 重启服务后，持久化快照含已到期闲置分组与单窗口分组必须 100% 通过 validate_storage 加载。
    service.release().await;
    let restarted = Antigravity::open_for_test(root).unwrap();
    let loaded = restarted
        .subscription_usage(cfg.clone(), false, false, false)
        .await
        .unwrap();
    assert!(
        loaded["cacheStatus"]["error"].is_null(),
        "重启加载含已到期闲置分组的快照不得报 storage_failed: {loaded}"
    );
    assert_eq!(loaded["usage"]["groups"].as_array().unwrap().len(), 3);
    assert_five_hour_pct(&loaded, 35.0);
    restarted.release().await;
}

#[cfg(windows)]
#[tokio::test]
async fn agy_019_true_cli_incomplete_enforces_300s_tui_fallback_cooldown() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write_app_storage_user(root, "cooldown@example.test");
    let cli = write_fake_agy_cmd(
        root,
        FakeAgyCmdOpts {
            acp_log_line: None,
            usage_handler: FakeUsageHandler::Script {
                log_line: ">>\"%~dp0usage-calls.txt\" echo usage",
            },
            tui_log_line: Some(">>\"%~dp0tui-starts.txt\" echo tui"),
            tui_script: "fake-tui.ps1",
        },
    );
    write_fake_acp_fixed(root, "g1-pro", "Google AI Pro");
    write_fake_usage_script(root, "");
    write_fake_tui_script(
        root,
        "fake-tui.ps1",
        r#"  $mode = ([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'tui-mode.txt'))).Trim()
  $quota = if ($mode -eq 'incomplete') {
    @{ 'ai-credits' = @{ remaining_amount = 10 } }
  } else {
    @{
      'gemini-5h' = @{ remaining_fraction = 0.7; reset_time = '1970-01-01T00:00:00Z' }
      'gemini-weekly' = @{ remaining_fraction = 0.6; reset_time = '1970-01-01T00:00:00Z' }
    }
  }
  $data = @{ email = 'cooldown@example.test'; agent_state = 'idle'; conversation_id = ''; quota = $quota }"#,
        120,
        true,
    );
    std::fs::write(root.join("tui-mode.txt"), "ok").unwrap();
    std::fs::write(root.join("usage-mode.txt"), "ok").unwrap();
    let empty_groups_doc = cli_usage_doc(vec![], Some(""));
    std::fs::write(root.join("usage-reply.json"), empty_groups_doc.to_string()).unwrap();

    let cfg = local_cfg(cli.to_string_lossy().into_owned());
    let service = Antigravity::open_for_test(root).unwrap();

    // 1. 首次走 TUI 建立有效基线快照（30% 已用）并确认邮箱。
    let initial = service
        .subscription_usage(cfg.clone(), true, false, false)
        .await
        .unwrap();
    assert!(initial["cacheStatus"]["error"].is_null());
    assert_five_hour_pct(&initial, 30.0);
    let tui_calls_baseline = count_file_lines(root, "calls.txt");
    assert_eq!(tui_calls_baseline, 1);

    // 2. 第 1 次真 cli_incomplete（groups 为空）：允许尝试 1 次 TUI 兜底（此处模拟 TUI 亦返回不完整）。
    std::fs::write(root.join("tui-mode.txt"), "incomplete").unwrap();
    let first_incomplete = expire_and_refresh_usage(&service, &cfg, 100).await;
    assert_eq!(
        first_incomplete["cacheStatus"]["error"]["kind"],
        "incomplete"
    );
    assert_five_hour_pct(&first_incomplete, 30.0);
    assert_eq!(count_file_lines(root, "usage-calls.txt"), 1);
    assert_eq!(
        count_file_lines(root, "calls.txt"),
        tui_calls_baseline + 1,
        "首次遇到真 cli_incomplete 允许尝试 1 次 TUI 兜底"
    );

    // 3. 16s 后（FAILURE_RETRY 到期但距上次 TUI 兜底不足 300s）再次遇到真 cli_incomplete：
    //    必须跳过 ConPTY TUI 回退，不得再次触发 TUI！
    set_usage_cache_checked(&service, &cfg, Instant::now() - Duration::from_secs(16)).await;
    let _ = service
        .subscription_usage(cfg.clone(), true, false, false)
        .await
        .unwrap();
    let second_incomplete = wait_usage_settled(&service, &cfg, 100).await;
    assert_eq!(
        second_incomplete["cacheStatus"]["error"]["kind"],
        "incomplete"
    );
    assert_five_hour_pct(&second_incomplete, 30.0);
    assert_eq!(
        count_file_lines(root, "usage-calls.txt"),
        2,
        "15s 后仍允许轻量 CLI 探活恢复"
    );
    assert_eq!(
        count_file_lines(root, "calls.txt"),
        tui_calls_baseline + 1,
        "300s 独立冷却期内再次遇到真 cli_incomplete 必须跳过 ConPTY TUI 回退"
    );

    // 4. 距上次 TUI 兜底满 300s 后允许再次尝试 1 次 TUI 并恢复正常快照。
    let base = Instant::now();
    assert!(allow_cli_incomplete_tui_fallback(None, base));
    assert!(!allow_cli_incomplete_tui_fallback(
        Some(base - Duration::from_secs(299)),
        base
    ));
    assert!(allow_cli_incomplete_tui_fallback(
        Some(base - Duration::from_secs(300)),
        base
    ));

    std::fs::write(root.join("tui-mode.txt"), "ok").unwrap();
    {
        let mut cache = service.quota_usage_cache.lock().await;
        let entry = cache.get_mut(&cfg.instance_id()).unwrap();
        entry.checked = Some(Instant::now() - Duration::from_secs(16));
        entry.cli_incomplete_tui_fallback_at =
            Some(Instant::now() - CLI_INCOMPLETE_TUI_FALLBACK_COOLDOWN - Duration::from_secs(1));
    }
    let _ = service
        .subscription_usage(cfg.clone(), true, false, false)
        .await
        .unwrap();
    let recovered_after_300s = wait_usage_settled(&service, &cfg, 100).await;
    assert!(
        recovered_after_300s["cacheStatus"]["error"].is_null(),
        "满 300s 后再次触发 TUI 兜底应允许恢复: {recovered_after_300s}"
    );
    assert_eq!(count_file_lines(root, "usage-calls.txt"), 3);
    assert_eq!(
        count_file_lines(root, "calls.txt"),
        tui_calls_baseline + 2,
        "满 300s 后必须允许再次尝试 1 次 TUI 兜底"
    );

    service.release().await;
}

#[cfg(windows)]
#[tokio::test]
async fn agy_019_coldstart_login_status_scope_change_preserves_300s_cli_incomplete_cooldown() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let cli = root.join("fake-agy.cmd");
    let cmd_body = [
        "@echo off",
        "if /I \"%~1\"==\"acp\" goto :acp",
        "if /I \"%~1\"==\"usage\" goto :usage",
        "if /I \"%~1\"==\"login\" goto :login",
        ">>\"%~dp0tui-starts.txt\" echo tui",
        "powershell.exe -NoLogo -NoProfile -NonInteractive -File \"%~dp0fake-tui.ps1\"",
        "exit /b %ERRORLEVEL%",
        ":login",
        "echo Logged in as coldstart@example.test",
        "exit /b 0",
        ":acp",
        "powershell.exe -NoLogo -NoProfile -NonInteractive -File \"%~dp0fake-acp.ps1\"",
        "exit /b %ERRORLEVEL%",
        ":usage",
        ">>\"%~dp0usage-calls.txt\" echo usage",
        "powershell.exe -NoLogo -NoProfile -NonInteractive -File \"%~dp0fake-usage.ps1\"",
        "exit /b %ERRORLEVEL%",
    ]
    .join("\r\n");
    std::fs::write(&cli, format!("{cmd_body}\r\n")).unwrap();
    write_fake_acp_fixed(root, "g1-pro", "Google AI Pro");
    write_fake_usage_script(root, "");
    write_fake_tui_script(
        root,
        "fake-tui.ps1",
        r#"  $data = @{ email = 'coldstart@example.test'; agent_state = 'idle'; conversation_id = ''; quota = @{ 'ai-credits' = @{ remaining_amount = 10 } } }"#,
        120,
        true,
    );
    std::fs::write(root.join("usage-mode.txt"), "ok").unwrap();
    std::fs::write(
        root.join("usage-reply.json"),
        cli_usage_doc(vec![], Some("")).to_string(),
    )
    .unwrap();

    let cfg = local_cfg(cli.to_string_lossy().into_owned());
    let service = Antigravity::open_for_test(root).unwrap();

    // 1. 1.5.28+ 冷启无缓存：login --status 确认邮箱切换 scope，随后 CLI 空分组触发第 1 次 TUI 兜底并记录冷却。
    let first = service
        .subscription_usage(cfg.clone(), true, false, false)
        .await
        .unwrap();
    assert_eq!(first["cacheStatus"]["error"]["kind"], "incomplete");
    assert_eq!(count_file_lines(root, "usage-calls.txt"), 1);
    assert_eq!(count_file_lines(root, "calls.txt"), 1);

    // 2. 16s 后（FAILURE_RETRY 到期、仍在 300s 冷却期内）：新 scope 下的 300s 冷却不得因首次切换 scope 被清零。
    set_usage_cache_checked(&service, &cfg, Instant::now() - Duration::from_secs(16)).await;
    let _ = service
        .subscription_usage(cfg.clone(), true, false, false)
        .await
        .unwrap();
    let second = wait_usage_settled(&service, &cfg, 100).await;
    assert_eq!(second["cacheStatus"]["error"]["kind"], "incomplete");
    assert_eq!(count_file_lines(root, "usage-calls.txt"), 2);
    assert_eq!(
        count_file_lines(root, "calls.txt"),
        1,
        "冷启经 login --status 切换 scope 后首次 cli_incomplete 的 300s 冷却必须被保留，16s 后不得二次拉起 TUI"
    );

    // 3. CLI 升级触发 invalidate_version_caches 时同步清零 cli_incomplete_tui_fallback_at。
    service.invalidate_version_caches(&cfg.instance_id()).await;
    {
        let cache = service.quota_usage_cache.lock().await;
        assert!(
            cache
                .get(&cfg.instance_id())
                .and_then(|e| e.cli_incomplete_tui_fallback_at)
                .is_none(),
            "agy update 清理版本缓存时应一并清零 cli_incomplete 冷却"
        );
    }

    service.release().await;
}

#[tokio::test]
async fn agy_019_rework_epoch_change_clears_inflight_cli_incomplete_tui_cooldown() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let cfg = local_cfg("fake-agy-epoch".to_owned());
    let service = Antigravity::open_for_test(root).unwrap();
    let scope = service.quota_identity(&cfg).await.scope;
    let initial_epoch = service
        .quota_version_epoch
        .load(std::sync::atomic::Ordering::Acquire);

    // 模拟旧 CLI 探测在途命中真 cli_incomplete 并记录了 300s 冷却，提交前发生 agy update 推进 quota_version_epoch。
    service.invalidate_version_caches(&cfg.instance_id()).await;
    let session = QuotaProbeSession {
        config: &cfg,
        instance: cfg.instance_id(),
        expected: scope.clone(),
        tier_probe: None,
        cli_usage_unsupported: true,
        cli_login_status_unsupported: true,
        cli_incomplete_tui_fallback: Some((scope.clone(), Instant::now())),
        has_usable_cache: false,
        tui_email_verified: false,
        failure: crate::cache::failure("incomplete", "cli_incomplete"),
        retain_on_error: true,
        wake_policy: crate::wsl_gateway::WakePolicy::RequireRunning,
    };
    let _ = service
        .publish_and_cache_quota_usage(
            session,
            Value::Null,
            Value::Null,
            QuotaCacheCommitOpts {
                original_scope: &scope,
                version_epoch: initial_epoch,
                tier_conflict_origin: false,
            },
        )
        .await;

    let cache = service.quota_usage_cache.lock().await;
    let entry = cache
        .get(&cfg.instance_id())
        .expect("提交后应写入 quota_usage_cache 缓存项");
    assert!(
        !entry.cli_usage_unsupported && !entry.cli_login_status_unsupported,
        "epoch 变更后旧 CLI 不支持标记必须清零"
    );
    assert!(
        entry.cli_incomplete_tui_fallback_at.is_none(),
        "探测在途发生 invalidate_version_caches 推进 quota_version_epoch 时，必须同步丢弃旧 CLI 产生的 cli_incomplete 300s 冷却"
    );
    drop(cache);
    service.release().await;
}

fn global_transcript_cache_test_lock() -> &'static StdMutex<()> {
    static LOCK: OnceLock<StdMutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| StdMutex::new(()))
}

#[test]
fn opt060_h2_production_scan_skips_unchanged_files_without_reopening() {
    let _global_cache_guard = global_transcript_cache_test_lock()
        .lock()
        .unwrap_or_else(|err| err.into_inner());
    let dir = tempfile::tempdir().unwrap();
    let gemini = dir.path().join(".gemini");
    let end_ms = rfc3339_ms("2026-11-26T17:00:00Z");
    let now = rfc3339_ms("2026-11-26T15:00:00Z");
    let specs = vec![five_hour_spec("gemini", end_ms)];
    let prices = json!({
        "gemini-4-neon": {
            "input_cost_per_token": 3e-6,
            "cache_read_input_token_cost": 3e-7,
            "output_cost_per_token": 1.5e-5
        }
    });

    // 构造 10 个独立转录文件，每个文件贡献 1000 + 200 = 1200 Token。
    let mut paths = Vec::new();
    for i in 0..10usize {
        let line = format!(
            r#"{{"type":"PLANNER_RESPONSE","step_index":1,"created_at":"2026-11-26T14:0{i}:00Z","model":"gemini-4-neon-high","input_tokens":1000,"cache_read_tokens":0,"output_tokens":200}}"#
        );
        let path = write_transcript_lines(
            &gemini,
            "antigravity-cli",
            &format!("cache-prod-{i:02}"),
            &[&line],
        );
        set_file_mtime_ms(&path, now);
        paths.push(path);
    }

    let first = scan_local_transcript_windows_detailed(&gemini, &specs, &prices, now);
    assert!(first.failure_reason.is_none());
    assert!(first.incomplete_windows.is_empty());
    assert_eq!(first.metrics["gemini:fiveHour"]["usedTokens"], 10 * 1200);

    // 保持前 9 个文件的 (mtime_ms, file_len) 完全不变，但把磁盘内容等长篡改为损坏 JSON：
    // 若二次扫描未命中单文件缓存而再次 File::open / 解析，则会立即把 5h 窗口标为 incomplete。
    for path in &paths[..9] {
        let orig_len = std::fs::metadata(path).unwrap().len() as usize;
        let prefix = r#"{"type":"PLANNER_RESPONSE", corrupted"#;
        assert!(orig_len >= prefix.len() + 1);
        let mut tampered = String::with_capacity(orig_len);
        tampered.push_str(prefix);
        for _ in 0..(orig_len - prefix.len() - 1) {
            tampered.push(' ');
        }
        tampered.push('\n');
        assert_eq!(tampered.len(), orig_len);
        std::fs::write(path, tampered).unwrap();
        set_file_mtime_ms(path, now);
    }

    // 修改第 10 个文件，追加一条新计费行（300 + 50 = 350 Token），并推进 mtime。
    let changed_line_1 = r#"{"type":"PLANNER_RESPONSE","step_index":1,"created_at":"2026-11-26T14:09:00Z","model":"gemini-4-neon-high","input_tokens":1000,"cache_read_tokens":0,"output_tokens":200}"#;
    let changed_line_2 = r#"{"type":"PLANNER_RESPONSE","step_index":2,"created_at":"2026-11-26T14:15:00Z","model":"gemini-4-neon-high","input_tokens":300,"cache_read_tokens":0,"output_tokens":50}"#;
    let changed_path = write_transcript_lines(
        &gemini,
        "antigravity-cli",
        "cache-prod-09",
        &[changed_line_1, changed_line_2],
    );
    set_file_mtime_ms(&changed_path, now + 1_000);

    let second = scan_local_transcript_windows_detailed(&gemini, &specs, &prices, now + 1_000);
    assert!(
        second.failure_reason.is_none(),
        "未变 9 文件命中缓存后不得报读盘错误: {:?}",
        second.failure_reason
    );
    assert!(
        second.incomplete_windows.is_empty(),
        "OPT-060 H-2：未变 9 文件命中缓存时必须 0 次重开解析（未触碰篡改内容）: {:?}",
        second.incomplete_windows
    );
    assert_eq!(
        second.metrics["gemini:fiveHour"]["usedTokens"],
        10 * 1200 + 350,
        "二次扫描应合并 9 个缓存文件与 1 个重读修改文件的精确增量 Token"
    );
}

#[test]
fn opt060_h2_file_cache_incremental_counts_and_full_rescan_equivalence() {
    let dir = tempfile::tempdir().unwrap();
    let gemini = dir.path().join(".gemini");
    let end_ms = rfc3339_ms("2026-11-26T17:00:00Z");
    let now = rfc3339_ms("2026-11-26T15:00:00Z");
    let specs = vec![
        five_hour_spec("gemini", end_ms),
        five_hour_spec("thirdParty", end_ms),
    ];
    let prices = json!({
        "gemini-4-neon": {
            "input_cost_per_token": 3e-6,
            "cache_read_input_token_cost": 3e-7,
            "output_cost_per_token": 1.5e-5
        },
        "claude-sonnet-4-5": {
            "input_cost_per_token": 3e-6,
            "cache_read_input_token_cost": 3e-7,
            "output_cost_per_token": 1.5e-5
        }
    });

    for i in 0..10usize {
        let model = if i % 2 == 0 {
            "gemini-4-neon-high"
        } else {
            "claude-sonnet-4-5-high"
        };
        let line = format!(
            r#"{{"type":"PLANNER_RESPONSE","step_index":1,"created_at":"2026-11-26T14:0{i}:00Z","model":"{model}","input_tokens":1000,"cache_read_tokens":2000,"output_tokens":100}}"#
        );
        let path = write_transcript_lines(
            &gemini,
            "antigravity-cli",
            &format!("cache-cnt-{i:02}"),
            &[&line],
        );
        set_file_mtime_ms(&path, now);
    }

    let cache = StdMutex::new(TranscriptUsageFileCache::new(
        TRANSCRIPT_USAGE_FILE_CACHE_CAPACITY,
    ));
    let hits = AtomicU64::new(0);
    let misses = AtomicU64::new(0);
    let parses = AtomicU64::new(0);
    let counters = TranscriptUsageCountersRef {
        hits: &hits,
        misses: &misses,
        file_parses: &parses,
    };

    // 1. 首次扫描 10 个文件：全部未命中并解析 10 次。
    let first = scan_local_transcript_windows_detailed_with_cache(
        &gemini, &specs, &prices, now, &cache, &counters,
    );
    assert!(first.failure_reason.is_none());
    assert!(first.incomplete_windows.is_empty());
    assert_eq!(hits.load(Ordering::Relaxed), 0);
    assert_eq!(misses.load(Ordering::Relaxed), 10);
    assert_eq!(parses.load(Ordering::Relaxed), 10);
    assert_eq!(cache.lock().unwrap().len(), 10);

    // 2. 仅修改第 3 个文件，其余 9 个保持不变：二次扫描解析增量严格 == 1，命中增量严格 == 9。
    let line_orig = r#"{"type":"PLANNER_RESPONSE","step_index":1,"created_at":"2026-11-26T14:03:00Z","model":"claude-sonnet-4-5-high","input_tokens":1000,"cache_read_tokens":2000,"output_tokens":100}"#;
    let line_added = r#"{"type":"PLANNER_RESPONSE","step_index":2,"created_at":"2026-11-26T14:30:00Z","model":"claude-sonnet-4-5-high","input_tokens":500,"cache_read_tokens":1000,"output_tokens":50}"#;
    let modified_path = write_transcript_lines(
        &gemini,
        "antigravity-cli",
        "cache-cnt-03",
        &[line_orig, line_added],
    );
    set_file_mtime_ms(&modified_path, now + 5_000);

    let second = scan_local_transcript_windows_detailed_with_cache(
        &gemini,
        &specs,
        &prices,
        now + 5_000,
        &cache,
        &counters,
    );
    assert!(second.failure_reason.is_none());
    assert!(second.incomplete_windows.is_empty());
    assert_eq!(
        hits.load(Ordering::Relaxed),
        9,
        "未变 9 个文件必须全部命中缓存"
    );
    assert_eq!(
        misses.load(Ordering::Relaxed),
        11,
        "仅修改的 1 个文件应触发 cache miss"
    );
    assert_eq!(
        parses.load(Ordering::Relaxed),
        11,
        "OPT-060 H-2：修改 1 个文件后解析计数增量必须严格为 1"
    );

    // 3. 清空缓存做全量重扫：两份结果必须 100% 逐字段等价。
    cache.lock().unwrap().clear();
    let full_rescan = scan_local_transcript_windows_detailed_with_cache(
        &gemini,
        &specs,
        &prices,
        now + 5_000,
        &cache,
        &counters,
    );
    assert_eq!(second.failure_reason, full_rescan.failure_reason);
    assert_eq!(second.incomplete_windows, full_rescan.incomplete_windows);
    assert_eq!(second.metrics, full_rescan.metrics);
    assert_eq!(parses.load(Ordering::Relaxed), 21);
}

#[test]
fn opt060_h2_file_cache_preserves_rewind_healing_price_invalidation_and_5h_to_7d_windows() {
    let dir = tempfile::tempdir().unwrap();
    let gemini = dir.path().join(".gemini");
    let end_5h = rfc3339_ms("2026-11-26T17:00:00Z");
    let end_7d = end_5h + 3 * 24 * 3600 * 1000;
    let now = rfc3339_ms("2026-11-26T15:00:00Z");

    let spec_5h = five_hour_spec("gemini", end_5h);
    let spec_7d = ActiveWindowSpec {
        group_id: "gemini".into(),
        window_key: "sevenDay".into(),
        start_ms: end_7d - 7 * 24 * 3600 * 1000,
        end_ms: end_7d,
        scan_start_ms: end_7d - 7 * 24 * 3600 * 1000,
    };

    // 单文件同时包含：
    // - 2 天前（在 7d 内、5h 外）的调用：800 + 200 = 1000 Token
    // - 5h 内先坏后好治愈的 step 1：1000 + 2000 + 100 = 3100 Token
    // - /rewind 后新分支 step 1：500 + 0 + 50 = 550 Token
    // - 未来时钟越界（> now + 30s）的异常行与有效行：两者都必须在聚合阶段被忽略，不得污染结果
    let rows = [
        r#"{"type":"USER_INPUT","step_index":0,"created_at":"2026-11-24T10:00:00Z","content":"old day"}"#,
        r#"{"type":"PLANNER_RESPONSE","step_index":1,"created_at":"2026-11-24T10:01:00Z","model":"gemini-4-neon-high","input_tokens":800,"cache_read_tokens":0,"output_tokens":200}"#,
        r#"{"type":"USER_INPUT","step_index":2,"created_at":"2026-11-26T14:00:00Z","content":"today"}"#,
        r#"{"type":"PLANNER_RESPONSE","step_index":3,"created_at":"2026-11-26T14:00:01Z","model":"gemini-4-neon-high","input_tokens":1000}"#,
        r#"{"type":"PLANNER_RESPONSE","step_index":3,"created_at":"2026-11-26T14:00:03Z","model":"gemini-4-neon-high","input_tokens":1000,"cache_read_tokens":2000,"output_tokens":100}"#,
        r#"{"type":"USER_INPUT","step_index":2,"created_at":"2026-11-26T14:05:00Z","content":"rewind today"}"#,
        r#"{"type":"PLANNER_RESPONSE","step_index":3,"created_at":"2026-11-26T14:05:02Z","model":"gemini-4-neon-high","input_tokens":500,"cache_read_tokens":0,"output_tokens":50}"#,
        r#"{"type":"PLANNER_RESPONSE","created_at":"2026-11-26T16:00:00Z","model":"gemini-4-neon-high","input_tokens":999}"#,
        r#"{"type":"PLANNER_RESPONSE","step_index":9,"created_at":"2026-11-26T16:01:00Z","model":"gemini-4-neon-high","input_tokens":9999,"cache_read_tokens":0,"output_tokens":1}"#,
    ];
    let path = write_transcript_lines(&gemini, "antigravity-cli", "sess-5h-7d", &rows);
    set_file_mtime_ms(&path, now);

    let prices_v1 = json!({
        "gemini-4-neon": {
            "input_cost_per_token": 3e-6,
            "cache_read_input_token_cost": 3e-7,
            "output_cost_per_token": 1.5e-5
        }
    });
    let prices_v2 = json!({
        "gemini-4-neon": {
            "input_cost_per_token": 6e-6,
            "cache_read_input_token_cost": 6e-7,
            "output_cost_per_token": 3e-5
        }
    });

    let cache = StdMutex::new(TranscriptUsageFileCache::new(
        TRANSCRIPT_USAGE_FILE_CACHE_CAPACITY,
    ));
    let hits = AtomicU64::new(0);
    let misses = AtomicU64::new(0);
    let parses = AtomicU64::new(0);
    let counters = TranscriptUsageCountersRef {
        hits: &hits,
        misses: &misses,
        file_parses: &parses,
    };

    // 1. 先扫 5h 窗口（仅 1 次解析，但缓存必须完整保留 2 天前的调用记录）。
    let out_5h = scan_local_transcript_windows_detailed_with_cache(
        &gemini,
        std::slice::from_ref(&spec_5h),
        &prices_v1,
        now,
        &cache,
        &counters,
    );
    assert!(out_5h.incomplete_windows.is_empty());
    assert_eq!(out_5h.metrics["gemini:fiveHour"]["usedTokens"], 3100 + 550);
    assert_eq!(parses.load(Ordering::Relaxed), 1);

    // 2. 再扫 5h + 7d 窗口：必须命中缓存（0 次重读），且 7d 精确包含 2 天前的 1000 Token！
    let out_both_cached = scan_local_transcript_windows_detailed_with_cache(
        &gemini,
        &[spec_5h.clone(), spec_7d.clone()],
        &prices_v1,
        now,
        &cache,
        &counters,
    );
    assert!(out_both_cached.incomplete_windows.is_empty());
    assert_eq!(hits.load(Ordering::Relaxed), 1);
    assert_eq!(parses.load(Ordering::Relaxed), 1);
    assert_eq!(
        out_both_cached.metrics["gemini:fiveHour"]["usedTokens"],
        3100 + 550
    );
    assert_eq!(
        out_both_cached.metrics["gemini:sevenDay"]["usedTokens"],
        1000 + 3100 + 550,
        "先扫 5h 入缓存后再扫 7d 绝不得漏算 2 天前的 1000 Token"
    );

    // 3. 价格表变化（单价翻倍）必须立即击穿缓存重算费用，且与清空缓存全量重扫完全一致。
    let cost_v1 = out_both_cached.metrics["gemini:sevenDay"]["usedCostUsd"]
        .as_f64()
        .unwrap();
    let out_v2 = scan_local_transcript_windows_detailed_with_cache(
        &gemini,
        &[spec_5h.clone(), spec_7d.clone()],
        &prices_v2,
        now,
        &cache,
        &counters,
    );
    assert_eq!(
        parses.load(Ordering::Relaxed),
        2,
        "价格表变化必须击穿单文件缓存重新解析计费"
    );
    let cost_v2 = out_v2.metrics["gemini:sevenDay"]["usedCostUsd"]
        .as_f64()
        .unwrap();
    assert!((cost_v2 - cost_v1 * 2.0).abs() < 1e-12);

    cache.lock().unwrap().clear();
    let out_v2_fresh = scan_local_transcript_windows_detailed_with_cache(
        &gemini,
        &[spec_5h, spec_7d],
        &prices_v2,
        now,
        &cache,
        &counters,
    );
    assert_eq!(out_v2.metrics, out_v2_fresh.metrics);
    assert_eq!(out_v2.incomplete_windows, out_v2_fresh.incomplete_windows);

    // 4. 未治愈的 Invalid（2 天前，5h 外、7d 内）：先扫 5h 不被毒化，再命中缓存扫 5h+7d 时 5h 正常、7d 精确 incomplete。
    let dir_inv = tempfile::tempdir().unwrap();
    let gemini_inv = dir_inv.path().join(".gemini");
    let inv_rows = [
        r#"{"type":"PLANNER_RESPONSE","step_index":1,"created_at":"2026-11-24T10:01:00Z","model":"gemini-4-neon-high","input_tokens":800}"#,
        r#"{"type":"PLANNER_RESPONSE","step_index":2,"created_at":"2026-11-26T14:10:00Z","model":"gemini-4-neon-high","input_tokens":400,"cache_read_tokens":0,"output_tokens":100}"#,
    ];
    let inv_path =
        write_transcript_lines(&gemini_inv, "antigravity-cli", "sess-inv-window", &inv_rows);
    set_file_mtime_ms(&inv_path, now);
    let parses_before_inv = parses.load(Ordering::Relaxed);
    let inv_5h = scan_local_transcript_windows_detailed_with_cache(
        &gemini_inv,
        &[five_hour_spec("gemini", end_5h)],
        &prices_v1,
        now,
        &cache,
        &counters,
    );
    assert!(inv_5h.incomplete_windows.is_empty());
    assert_eq!(inv_5h.metrics["gemini:fiveHour"]["usedTokens"], 500);
    assert_eq!(parses.load(Ordering::Relaxed), parses_before_inv + 1);

    let inv_both = scan_local_transcript_windows_detailed_with_cache(
        &gemini_inv,
        &[
            five_hour_spec("gemini", end_5h),
            ActiveWindowSpec {
                group_id: "gemini".into(),
                window_key: "sevenDay".into(),
                start_ms: end_7d - 7 * 24 * 3600 * 1000,
                end_ms: end_7d,
                scan_start_ms: end_7d - 7 * 24 * 3600 * 1000,
            },
        ],
        &prices_v1,
        now,
        &cache,
        &counters,
    );
    assert_eq!(
        parses.load(Ordering::Relaxed),
        parses_before_inv + 1,
        "二次扫 5h+7d 必须命中缓存 0 次重读"
    );
    assert_eq!(inv_both.metrics["gemini:fiveHour"]["usedTokens"], 500);
    assert!(inv_both.metrics["gemini:sevenDay"].is_null());
    assert_eq!(inv_both.incomplete_windows, vec!["gemini:sevenDay"]);

    // 5. 复核 S-2：同 step_index 先有窗口内合法 Valid 行，后被未来时钟（> observed_at_ms + 30s）的 Valid 或 Invalid 覆盖时，
    //    聚合阶段忽略未来覆盖行并准确恢复启用原合法 Valid 行（与旧版全量扫描 100% 等价）。
    let dir_fut = tempfile::tempdir().unwrap();
    let gemini_fut = dir_fut.path().join(".gemini");
    let fut_rows = [
        r#"{"type":"PLANNER_RESPONSE","step_index":1,"created_at":"2026-11-26T14:20:00Z","model":"gemini-4-neon-high","input_tokens":700,"cache_read_tokens":0,"output_tokens":100}"#,
        r#"{"type":"PLANNER_RESPONSE","step_index":1,"created_at":"2026-11-26T16:30:00Z","model":"gemini-4-neon-high","input_tokens":9000,"cache_read_tokens":0,"output_tokens":1000}"#,
        r#"{"type":"PLANNER_RESPONSE","step_index":2,"created_at":"2026-11-26T14:25:00Z","model":"gemini-4-neon-high","input_tokens":300,"cache_read_tokens":0,"output_tokens":50}"#,
        r#"{"type":"PLANNER_RESPONSE","step_index":2,"created_at":"2026-11-26T16:35:00Z","model":"gemini-4-neon-high","input_tokens":9999}"#,
    ];
    let fut_path = write_transcript_lines(
        &gemini_fut,
        "antigravity-cli",
        "sess-future-override",
        &fut_rows,
    );
    set_file_mtime_ms(&fut_path, now);
    let fut_out = scan_local_transcript_windows_detailed_with_cache(
        &gemini_fut,
        &[five_hour_spec("gemini", end_5h)],
        &prices_v1,
        now,
        &cache,
        &counters,
    );
    assert!(
        fut_out.incomplete_windows.is_empty(),
        "未来时钟越界的 Invalid 覆盖行不得毒化当前活跃 5h 窗口"
    );
    assert_eq!(
        fut_out.metrics["gemini:fiveHour"]["usedTokens"],
        800 + 350,
        "未来时钟行覆盖同 step_index 时必须保留原窗口内合法调用的 Token"
    );
}

#[test]
fn opt060_h2_file_cache_enforces_bounded_1024_lru_eviction() {
    let _global_cache_guard = global_transcript_cache_test_lock()
        .lock()
        .unwrap_or_else(|err| err.into_inner());
    assert_eq!(TRANSCRIPT_USAGE_FILE_CACHE_CAPACITY, 1_024);
    let mut cache = TranscriptUsageFileCache::new(TRANSCRIPT_USAGE_FILE_CACHE_CAPACITY);
    let mk_fp = |idx: u64| TranscriptUsageFingerprint {
        mtime_ms: 1_700_000_000_000 + idx,
        file_len: 128 + idx,
        prices_fingerprint: 0xdead_beef,
    };
    let mk_val = |idx: u64| {
        Arc::new(CachedTranscriptUsageFile {
            fingerprint: mk_fp(idx),
            single_calls: Vec::new(),
            single_invalids: Vec::new(),
            multi_obs_steps: Vec::new(),
            file_bad_at_ms: 0,
            had_trailing_incomplete: false,
        })
    };

    for idx in 0..1_024u64 {
        let key = PathBuf::from(format!("/fake/transcript-{idx}.jsonl"));
        cache.insert(key, mk_val(idx));
    }
    assert_eq!(cache.len(), 1_024);

    // 命中访问最早插入的 key_0，刷新其 LRU 访问序。
    let key_0 = PathBuf::from("/fake/transcript-0.jsonl");
    let key_1 = PathBuf::from("/fake/transcript-1.jsonl");
    assert!(cache.get(&key_0, mk_fp(0)).is_some());

    // 插入第 1,025 个条目：必须严格淘汰最久未访问的 key_1，保留刚访问的 key_0。
    let key_1024 = PathBuf::from("/fake/transcript-1024.jsonl");
    cache.insert(key_1024.clone(), mk_val(1_024));
    assert_eq!(cache.len(), 1_024);
    assert!(
        cache.contains_key(&key_0),
        "刚命中访问的条目不得被淘汰（必须是真正 LRU）"
    );
    assert!(
        !cache.contains_key(&key_1),
        "最久未访问的 key_1 必须被 LRU 淘汰"
    );
    assert!(cache.contains_key(&key_1024));

    // 继续写入超过上限的条目，总条目数恒定封顶 1,024。
    for idx in 1_025..1_100u64 {
        let key = PathBuf::from(format!("/fake/transcript-{idx}.jsonl"));
        cache.insert(key, mk_val(idx));
        assert_eq!(cache.len(), 1_024);
    }

    // 确认全局测试辅助接口可正常读写与清空（防止未使用警告并覆盖全局托管路径）。
    let _ = transcript_usage_cache_stats_for_test();
    clear_transcript_usage_cache_for_test();
}

#[test]
fn opt060_h2_file_cache_multi_observation_step_window_equivalence() {
    let end_5h = rfc3339_ms("2026-11-26T17:00:00Z");
    let end_7d = end_5h + 3 * 24 * 3600 * 1000;
    let now = rfc3339_ms("2026-11-26T15:00:00Z");
    let spec_5h = five_hour_spec("gemini", end_5h);
    let spec_7d = ActiveWindowSpec {
        group_id: "gemini".into(),
        window_key: "sevenDay".into(),
        start_ms: end_7d - 7 * 24 * 3600 * 1000,
        end_ms: end_7d,
        scan_start_ms: end_7d - 7 * 24 * 3600 * 1000,
    };
    let prices = json!({
        "gemini-4-neon": {
            "input_cost_per_token": 3e-6,
            "cache_read_input_token_cost": 3e-7,
            "output_cost_per_token": 1.5e-5
        }
    });

    // 独立逐行无缓存基线扫描函数（严格等价于原始全量逐行解析实现），用于数学等价性逐字节对照。
    let baseline_uncached_scan = |rows: &[&str], specs: &[ActiveWindowSpec]| -> LocalScanOutcome {
        #[derive(Default, Clone)]
        struct Acc {
            tokens: u64,
            cost_usd: f64,
            missing_price: bool,
            incomplete: bool,
        }
        let earliest_start = specs.iter().map(|s| s.scan_start_ms).min().unwrap_or(0);
        let max_allowed_ts = now.saturating_add(30_000);
        let mut acc = vec![Acc::default(); specs.len()];
        let mut file_calls: HashMap<(u64, u64), (u64, &'static str, u64, Option<f64>)> =
            HashMap::new();
        let mut invalid_calls: HashMap<(u64, u64), u64> = HashMap::new();
        let mut unkeyed_invalids: Vec<u64> = Vec::new();
        let mut branch_generation = 0u64;
        let mut prev_step: Option<u64> = None;

        for line in rows {
            let row: Value = serde_json::from_str(line).unwrap();
            let step_index = row.get("step_index").and_then(Value::as_u64);
            if let Some(step) = step_index {
                if prev_step.is_some_and(|prev| step < prev) {
                    branch_generation = branch_generation.saturating_add(1);
                }
                prev_step = Some(step);
            }
            if row["type"] != "PLANNER_RESPONSE" {
                continue;
            }
            let Some(ts_ms) = row
                .get("created_at")
                .and_then(Value::as_str)
                .map(rfc3339_ms)
            else {
                continue;
            };
            if ts_ms < earliest_start || ts_ms > max_allowed_ts {
                continue;
            }
            let input_opt = row.get("input_tokens").and_then(Value::as_u64);
            let output_opt = row.get("output_tokens").and_then(Value::as_u64);
            let cache_read = match row.get("cache_read_tokens") {
                None | Some(Value::Null) => Some(0),
                Some(v) => v.as_u64(),
            };
            let (Some(input), Some(cache_read), Some(output)) = (input_opt, cache_read, output_opt)
            else {
                if input_opt.is_some() || output_opt.is_some() {
                    if let Some(step) = step_index {
                        let key = (branch_generation, step);
                        if file_calls
                            .get(&key)
                            .is_none_or(|(prev_ts, _, _, _)| ts_ms > *prev_ts)
                        {
                            file_calls.remove(&key);
                            invalid_calls.insert(key, ts_ms);
                        }
                    } else {
                        unkeyed_invalids.push(ts_ms);
                    }
                }
                continue;
            };
            let step_tokens = input.saturating_add(cache_read).saturating_add(output);
            if step_tokens == 0 {
                continue;
            }
            let model_raw = row["model"].as_str().unwrap_or("");
            let (base_model, _) = local_store::split_model_effort(model_raw.trim());
            let Some(group_id) = classify_model_group(&base_model) else {
                continue;
            };
            let step_cost =
                estimate_step_cost_usd(&prices, &base_model, input, cache_read, output, None);
            if let Some(step) = step_index {
                let key = (branch_generation, step);
                invalid_calls.remove(&key);
                file_calls.insert(key, (ts_ms, group_id, step_tokens, step_cost));
            }
        }
        let mut bad_at_ms = 0u64;
        for ts_ms in invalid_calls.into_values().chain(unkeyed_invalids) {
            bad_at_ms = bad_at_ms.max(ts_ms);
        }
        if bad_at_ms > 0 {
            for (idx, spec) in specs.iter().enumerate() {
                if spec.scan_start_ms <= bad_at_ms {
                    acc[idx].incomplete = true;
                }
            }
        }
        for (_, (ts_ms, group_id, tokens, cost)) in file_calls {
            for (idx, spec) in specs.iter().enumerate() {
                if spec.group_id == group_id && ts_ms >= spec.scan_start_ms && ts_ms <= spec.end_ms
                {
                    acc[idx].tokens = acc[idx].tokens.saturating_add(tokens);
                    match cost {
                        Some(c) => acc[idx].cost_usd += c,
                        None => acc[idx].missing_price = true,
                    }
                }
            }
        }
        let mut out = serde_json::Map::new();
        let mut incomplete_windows = Vec::new();
        for (idx, spec) in specs.iter().enumerate() {
            let item = &acc[idx];
            if item.incomplete {
                incomplete_windows.push(format!("{}:{}", spec.group_id, spec.window_key));
                continue;
            }
            let cost_val = if item.tokens == 0 {
                Some(0.0)
            } else if !item.missing_price && item.cost_usd.is_finite() && item.cost_usd >= 0.0 {
                Some(item.cost_usd)
            } else {
                None
            };
            let mut metric = json!({
                "source": "antigravity-local-journal",
                "observedAtMs": now,
                "tokensObservedAtMs": now,
                "windowStartMs": spec.start_ms,
                "windowEndMs": spec.end_ms,
                "usedTokens": item.tokens,
            });
            if let Some(cost) = cost_val {
                metric["usedCostUsd"] = json!(cost);
                metric["costObservedAtMs"] = json!(now);
            }
            out.insert(format!("{}:{}", spec.group_id, spec.window_key), metric);
        }
        LocalScanOutcome {
            metrics: Value::Object(out),
            failure_reason: None,
            incomplete_windows,
        }
    };

    let run_cached_and_check =
        |name: &str, rows: &[&str], specs: &[ActiveWindowSpec]| -> LocalScanOutcome {
            let dir = tempfile::tempdir().unwrap();
            let gemini = dir.path().join(".gemini");
            let path = write_transcript_lines(&gemini, "antigravity-cli", name, rows);
            set_file_mtime_ms(&path, now);
            let cache = StdMutex::new(TranscriptUsageFileCache::new(
                TRANSCRIPT_USAGE_FILE_CACHE_CAPACITY,
            ));
            let hits = AtomicU64::new(0);
            let misses = AtomicU64::new(0);
            let parses = AtomicU64::new(0);
            let counters = TranscriptUsageCountersRef {
                hits: &hits,
                misses: &misses,
                file_parses: &parses,
            };
            let first = scan_local_transcript_windows_detailed_with_cache(
                &gemini, specs, &prices, now, &cache, &counters,
            );
            let second = scan_local_transcript_windows_detailed_with_cache(
                &gemini, specs, &prices, now, &cache, &counters,
            );
            let expected_uncached = baseline_uncached_scan(rows, specs);
            assert_eq!(
                parses.load(Ordering::Relaxed),
                1,
                "{name} 二次扫描应命中缓存"
            );
            assert_eq!(hits.load(Ordering::Relaxed), 1);
            assert_eq!(
                first.metrics, expected_uncached.metrics,
                "{name} 首次扫描必须与逐行无缓存基线完全相等"
            );
            assert_eq!(
                first.incomplete_windows, expected_uncached.incomplete_windows,
                "{name} 首次扫描 incomplete_windows 必须与逐行无缓存基线完全相等"
            );
            assert_eq!(first.metrics, second.metrics);
            assert_eq!(first.incomplete_windows, second.incomplete_windows);
            first
        };

    // 1) Invalid(T1 in 5h) -> Invalid(T2 > observed + 30s)：5h 必须保持 incomplete，严禁伪造 usedTokens=0。
    let seq1 = run_cached_and_check(
        "sess-inv-future-inv",
        &[
            r#"{"type":"PLANNER_RESPONSE","step_index":1,"created_at":"2026-11-26T14:10:00Z","model":"gemini-4-neon-high","input_tokens":500}"#,
            r#"{"type":"PLANNER_RESPONSE","step_index":1,"created_at":"2026-11-26T16:30:00Z","model":"gemini-4-neon-high","input_tokens":900}"#,
        ],
        std::slice::from_ref(&spec_5h),
    );
    assert_eq!(seq1.incomplete_windows, vec!["gemini:fiveHour"]);
    assert!(
        seq1.metrics["gemini:fiveHour"].is_null(),
        "窗口内 Invalid 后接未来越界 Invalid 时 5h 必须标 incomplete 不得伪造 0: {}",
        seq1.metrics
    );

    // 2) Invalid(T1 in 5h) -> 乱序窗口外 Valid(T0 < earliest_start)：5h 必须保持 incomplete，且 7d 窗口下 T0 合法治愈为 600tk。
    let seq2_5h = run_cached_and_check(
        "sess-inv-oow-valid",
        &[
            r#"{"type":"PLANNER_RESPONSE","step_index":1,"created_at":"2026-11-26T14:10:00Z","model":"gemini-4-neon-high","input_tokens":500}"#,
            r#"{"type":"PLANNER_RESPONSE","step_index":1,"created_at":"2026-11-24T10:00:00Z","model":"gemini-4-neon-high","input_tokens":500,"cache_read_tokens":0,"output_tokens":100}"#,
        ],
        std::slice::from_ref(&spec_5h),
    );
    assert_eq!(seq2_5h.incomplete_windows, vec!["gemini:fiveHour"]);
    assert!(
        seq2_5h.metrics["gemini:fiveHour"].is_null(),
        "窗口外旧 Valid 行不得跨窗治愈 5h 内的 Invalid: {}",
        seq2_5h.metrics
    );
    let seq2_7d = run_cached_and_check(
        "sess-inv-oow-valid-7d",
        &[
            r#"{"type":"PLANNER_RESPONSE","step_index":1,"created_at":"2026-11-26T14:10:00Z","model":"gemini-4-neon-high","input_tokens":500}"#,
            r#"{"type":"PLANNER_RESPONSE","step_index":1,"created_at":"2026-11-24T10:00:00Z","model":"gemini-4-neon-high","input_tokens":500,"cache_read_tokens":0,"output_tokens":100}"#,
        ],
        &[spec_5h.clone(), spec_7d.clone()],
    );
    assert!(seq2_7d.incomplete_windows.is_empty());
    assert_eq!(seq2_7d.metrics["gemini:sevenDay"]["usedTokens"], 600);

    // 3) 三行夹心 Valid(14:10, 100tk) -> Invalid(16:30 未来越界) -> Valid(14:20, 200tk)：精确为 200tk，不得双算 300tk。
    let seq3 = run_cached_and_check(
        "sess-valid-future-inv-valid",
        &[
            r#"{"type":"PLANNER_RESPONSE","step_index":1,"created_at":"2026-11-26T14:10:00Z","model":"gemini-4-neon-high","input_tokens":80,"cache_read_tokens":0,"output_tokens":20}"#,
            r#"{"type":"PLANNER_RESPONSE","step_index":1,"created_at":"2026-11-26T16:30:00Z","model":"gemini-4-neon-high","input_tokens":999}"#,
            r#"{"type":"PLANNER_RESPONSE","step_index":1,"created_at":"2026-11-26T14:20:00Z","model":"gemini-4-neon-high","input_tokens":160,"cache_read_tokens":0,"output_tokens":40}"#,
        ],
        std::slice::from_ref(&spec_5h),
    );
    assert!(seq3.incomplete_windows.is_empty());
    assert_eq!(
        seq3.metrics["gemini:fiveHour"]["usedTokens"], 200,
        "Valid->future Invalid->Valid 三行夹心必须精确覆盖为 200tk 不得双算 300tk: {}",
        seq3.metrics
    );

    // 4) 三行夹心 Valid(14:10, 100tk) -> Valid(16:30 未来越界, 999tk) -> Valid(14:15, 200tk)：精确为 200tk，不得退回 100tk。
    let seq4 = run_cached_and_check(
        "sess-valid-future-valid-valid",
        &[
            r#"{"type":"PLANNER_RESPONSE","step_index":1,"created_at":"2026-11-26T14:10:00Z","model":"gemini-4-neon-high","input_tokens":80,"cache_read_tokens":0,"output_tokens":20}"#,
            r#"{"type":"PLANNER_RESPONSE","step_index":1,"created_at":"2026-11-26T16:30:00Z","model":"gemini-4-neon-high","input_tokens":900,"cache_read_tokens":0,"output_tokens":99}"#,
            r#"{"type":"PLANNER_RESPONSE","step_index":1,"created_at":"2026-11-26T14:15:00Z","model":"gemini-4-neon-high","input_tokens":160,"cache_read_tokens":0,"output_tokens":40}"#,
        ],
        std::slice::from_ref(&spec_5h),
    );
    assert!(seq4.incomplete_windows.is_empty());
    assert_eq!(
        seq4.metrics["gemini:fiveHour"]["usedTokens"], 200,
        "Valid->future Valid->Valid 三行夹心必须精确更新为 200tk 不得退回 100tk: {}",
        seq4.metrics
    );
}

#[tokio::test]
async fn opt046_1c3_agy_stopped_wsl_and_five_min_idle_pause_background_quota_probe() {
    // 场景 A：Stopped WSL 后台自动轮询零唤醒返回持久化快照。
    let dir_stopped = tempfile::tempdir().unwrap();
    let stopped_distro = "opt046-1c3-agy-stopped";
    let _stopped_guard =
        crate::wsl_gateway::wake_policy::override_wsl_running_for_test(stopped_distro, false);
    let stopped_cfg = wsl_cfg(
        stopped_distro,
        "elves-test",
        "/home/elves-test/.local/bin/agy",
    );
    async fn seed_stale_usage(service: &Antigravity, cfg: &EnvConfig, scope: &str, snap: Value) {
        publish_and_cache_usage(service, cfg, scope, snap).await;
        set_usage_cache_checked(service, cfg, Instant::now() - Duration::from_secs(120)).await;
    }

    let service_stopped = Antigravity::open_for_test(dir_stopped.path()).unwrap();
    let initial = service_stopped.quota_identity(&stopped_cfg).await;
    let owner = confirm_identity(
        &service_stopped,
        &stopped_cfg,
        &initial.scope,
        Some("agy-stopped@example.test"),
        Some("Google AI Pro"),
        false,
    )
    .await;
    let future_reset = (chrono::Utc::now() + chrono::Duration::hours(3)).to_rfc3339();
    let snap = gemini_usage_snapshot(
        now_ms() - 120_000,
        Some(false),
        33.0,
        json!(future_reset),
        11.0,
        json!((chrono::Utc::now() + chrono::Duration::days(3)).to_rfc3339()),
    );
    seed_stale_usage(&service_stopped, &stopped_cfg, &owner.scope, snap.clone()).await;

    let before = crate::wsl_gateway::metrics_snapshot();
    let stopped_res = service_stopped
        .subscription_usage(stopped_cfg.clone(), true, false, false)
        .await
        .unwrap();
    let after = crate::wsl_gateway::metrics_snapshot();
    assert_eq!(
        stopped_res["refreshing"], false,
        "Stopped WSL 自动轮询不得拉起后台刷新"
    );
    assert_eq!(
        stopped_res["usage"]["groups"][0]["fiveHour"]["usedPercentage"],
        33.0
    );
    assert!(
        after.blocked_stopped_count > before.blocked_stopped_count,
        "Stopped WSL 拦截必须递增 blocked_stopped_count"
    );

    // 场景 B：Running WSL 连续空闲 >= 5 分钟、0 活跃宿主、未跨过 resetsAt 暂停自动探测；
    // 跨过 resetsAt 或手动刷新立即恢复。
    let dir_idle = tempfile::tempdir().unwrap();
    let idle_distro = "opt046-1c3-agy-idle";
    let _running_guard =
        crate::wsl_gateway::wake_policy::override_wsl_running_for_test(idle_distro, true);
    crate::wsl_gateway::wake_policy::set_foreground_idle_for_test(
        idle_distro,
        Duration::from_secs(360),
    );
    let idle_cfg = wsl_cfg(idle_distro, "elves-test", "/home/elves-test/.local/bin/agy");
    let service_idle = Antigravity::open_for_test(dir_idle.path()).unwrap();
    let idle_init = service_idle.quota_identity(&idle_cfg).await;
    let idle_owner = confirm_identity(
        &service_idle,
        &idle_cfg,
        &idle_init.scope,
        Some("agy-idle@example.test"),
        Some("Google AI Pro"),
        false,
    )
    .await;
    seed_stale_usage(&service_idle, &idle_cfg, &idle_owner.scope, snap.clone()).await;

    let paused = service_idle
        .subscription_usage(idle_cfg.clone(), true, false, false)
        .await
        .unwrap();
    assert_eq!(
        paused["refreshing"], false,
        "决策 1A：Running WSL 空闲 >= 5 分钟且未跨过 resetsAt 时必须暂停后台自动探测: {paused}"
    );
    assert_eq!(
        paused["usage"]["groups"][0]["fiveHour"]["usedPercentage"],
        33.0
    );

    // 跨过 resetsAt 后立即恢复探测：observedAtMs 须新于上一份快照，确保 quota_snapshots.publish 覆盖生效。
    let expired_snap = gemini_usage_snapshot(
        now_ms() - 60_000,
        Some(false),
        33.0,
        json!((chrono::Utc::now() - chrono::Duration::seconds(10)).to_rfc3339()),
        11.0,
        json!((chrono::Utc::now() + chrono::Duration::days(3)).to_rfc3339()),
    );
    seed_stale_usage(&service_idle, &idle_cfg, &idle_owner.scope, expired_snap).await;
    let resumed_reset = service_idle
        .subscription_usage(idle_cfg.clone(), true, false, false)
        .await
        .unwrap();
    assert_eq!(
        resumed_reset["refreshing"], true,
        "决策 1A：跨过 resetsAt 后即使仍在空闲期也必须立即恢复探测: {resumed_reset}"
    );

    // 等待上一后台任务释放锁后，恢复未过期快照测试手动刷新立即恢复并刷新前台活跃时钟。
    let lock = service_idle
        .lock(&format!("quota-usage:{}", idle_cfg.instance_id()))
        .await;
    let _drain = lock.lock().await;
    drop(_drain);
    seed_stale_usage(&service_idle, &idle_cfg, &idle_owner.scope, snap).await;
    crate::wsl_gateway::wake_policy::set_foreground_idle_for_test(
        idle_distro,
        Duration::from_secs(360),
    );
    let resumed_manual = service_idle
        .subscription_usage(idle_cfg.clone(), true, false, true)
        .await
        .unwrap();
    assert_eq!(
        resumed_manual["refreshing"], true,
        "AGY 手动刷新须绕过空闲静默立即恢复探测: {resumed_manual}"
    );
    assert!(
        crate::wsl_gateway::idle_duration(idle_distro) < Duration::from_secs(5),
        "AGY 手动刷新须刷新前台活跃时钟"
    );
    crate::wsl_gateway::wake_policy::clear_foreground_activity_for_test(idle_distro);
    service_stopped.release().await;
    service_idle.release().await;
}
