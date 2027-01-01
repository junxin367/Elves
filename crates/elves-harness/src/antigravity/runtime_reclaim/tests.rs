use std::time::Duration;

use serde_json::json;

use super::super::acp::AcpClient;
use super::super::tests::audit_fixture;
use super::super::{PendingRequest, PendingRequestKind, input_receipt, projection};
use super::*;

fn build_node_piped_command(args: &[&str]) -> tokio::process::Command {
    let mut command = crate::process::hidden_tokio_command("node");
    command
        .args(args)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    command
}

struct ReleaseSignalOnDrop(std::path::PathBuf);

impl Drop for ReleaseSignalOnDrop {
    fn drop(&mut self) {
        let _ = std::fs::write(&self.0, b"release");
    }
}

fn build_eof_gated_db_holder_script(
    eof_marker: &std::path::Path,
    release_marker: &std::path::Path,
) -> String {
    format!(
        "const fs=require('fs'), rl=require('readline'); \
         const fd=fs.openSync(process.argv[1],'r+'); \
         const eofFlag={}; \
         const releaseFlag={}; \
         console.log(JSON.stringify({{ready:true}})); \
         rl.createInterface({{input:process.stdin}}).on('line',l=>{{try{{const q=JSON.parse(l); if(q.id!=null) console.log(JSON.stringify({{id:q.id,result:{{}}}}));}}catch{{}}}}); \
         process.stdin.on('end', () => {{ \
           fs.writeFileSync(eofFlag, 'eof'); \
           const timer = setInterval(() => {{ \
             if (fs.existsSync(releaseFlag)) {{ \
               clearInterval(timer); \
               fs.closeSync(fd); \
               process.exit(0); \
             }} \
           }}, 10); \
         }});",
        serde_json::to_string(&eof_marker.to_string_lossy()).unwrap(),
        serde_json::to_string(&release_marker.to_string_lossy()).unwrap(),
    )
}

async fn wait_for_marker_file(
    marker: &std::path::Path,
    timeout: Duration,
    timeout_msg: &str,
    mut on_tick: impl FnMut(),
) {
    let deadline = std::time::Instant::now() + timeout;
    while !marker.exists() {
        assert!(std::time::Instant::now() < deadline, "{timeout_msg}");
        on_tick();
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

async fn spawn_quiet_node_client() -> Arc<AcpClient> {
    let command = build_node_piped_command(&["-e", "process.stdin.resume();"]);
    let (client, _channels) = AcpClient::spawn_command(command).await.unwrap();
    client
}

/// 在已有服务上追加一个空闲会话（独立的假 agy 进程），默认与审计会话属于同一实例。
async fn add_session(
    service: &Arc<Antigravity>,
    id: &str,
    distribution: Option<&str>,
) -> Arc<ActiveRuntime> {
    let client = spawn_quiet_node_client().await;
    let runtime = Arc::new(ActiveRuntime::standalone(
        client,
        id.into(),
        None::<input_receipt::Source>,
        json!(null),
        false,
        false,
        false,
    ));
    let mut conversation = service.saved.read_snapshot().conversations["antigravity-audit"].clone();
    conversation.id = id.into();
    conversation.native_id = id.into();
    if let Some(distribution) = distribution {
        conversation.config.distribution = distribution.into();
        conversation.config.user = "tester".into();
    }
    service
        .saved
        .lock()
        .await
        .conversations
        .insert(id.into(), conversation);
    service
        .runtimes
        .lock()
        .await
        .insert(id.into(), runtime.clone());
    runtime
}

/// 把空闲判定降到 0，让测试不必真的等 5 分钟。
fn immediately() -> ReclaimPolicy {
    ReclaimPolicy {
        idle_after: Duration::ZERO,
        cap_min_idle: Duration::ZERO,
        background_pin_max: Duration::from_secs(4 * 60 * 60),
        ..ReclaimPolicy::default()
    }
}

const QUIET_FIXTURE: &str = r#"console.log(JSON.stringify({jsonrpc:"2.0",id:q.id,result:{}}));"#;

#[tokio::test]
async fn idle_runtime_is_removed_from_the_map_and_its_process_closed() {
    let (_dir, service, _auth, runtime) = audit_fixture(QUIET_FIXTURE, false, false).await;
    assert!(
        service
            .runtimes
            .lock()
            .await
            .contains_key("antigravity-audit")
    );
    let reclaimed = service.reclaim_runtimes(&immediately()).await;
    assert_eq!(reclaimed, 1);
    assert!(
        !service
            .runtimes
            .lock()
            .await
            .contains_key("antigravity-audit"),
        "空闲会话的进程应被摘除"
    );
    assert!(!runtime.client.is_live(), "被回收的进程必须已关闭");
}

#[tokio::test]
async fn runtime_that_is_not_idle_long_enough_is_kept() {
    let (_dir, service, _auth, runtime) = audit_fixture(QUIET_FIXTURE, false, false).await;
    // 默认策略要求空闲 5 分钟，刚收发过帧的进程不能被回收。
    assert_eq!(service.reclaim_runtimes(&ReclaimPolicy::default()).await, 0);
    assert!(runtime.client.is_live());
    assert!(
        service
            .runtimes
            .lock()
            .await
            .contains_key("antigravity-audit")
    );
    runtime.client.close().await;
}

#[tokio::test]
async fn running_turn_and_pending_approval_are_never_reclaimed() {
    let (_dir, service, _auth, runtime) = audit_fixture(QUIET_FIXTURE, true, false).await;
    assert_eq!(
        service.reclaim_runtimes(&immediately()).await,
        0,
        "执行中的会话不能回收"
    );
    assert!(runtime.client.is_live());

    // 轮次结束但还有待处理审批：同样不能回收。
    {
        let mut saved = service.saved.lock().await;
        let conversation = saved.conversations.get_mut("antigravity-audit").unwrap();
        conversation.active_turn_id = None;
        conversation.turns.clear();
    }
    service.requests.lock().await.insert(
        "antigravity-audit".into(),
        std::iter::once((
            "req-1".to_owned(),
            PendingRequest {
                rpc_id: json!(7),
                runtime: runtime.clone(),
                turn_id: None,
                response_gate: Arc::new(tokio::sync::Mutex::new(())),
                kind: PendingRequestKind::Permission(projection::map_permission_request(
                    "antigravity-audit",
                    "req-1",
                    &json!({}),
                )),
            },
        ))
        .collect(),
    );
    assert_eq!(
        service.reclaim_runtimes(&immediately()).await,
        0,
        "有待处理审批的会话不能回收"
    );
    assert!(runtime.client.is_live());
    runtime.client.close().await;
}

#[tokio::test]
async fn unsettled_background_command_pins_the_runtime_until_the_pin_expires() {
    let (_dir, service, _auth, runtime) = audit_fixture(QUIET_FIXTURE, false, false).await;
    {
        let mut saved = service.saved.lock().await;
        let conversation = saved.conversations.get_mut("antigravity-audit").unwrap();
        // 与 task_notices 的结算规则一致：已启动、状态未结算的后台命令，任务编号带本会话原生 ID 前缀。
        conversation.turns = vec![json!({
            "id": "turn-1", "status": "completed",
            "items": [{
                "type": "commandExecution",
                "backgroundTaskId": "audit/task-3",
                "backgroundStatus": "unknown",
            }],
        })]
        .into();
    }
    assert_eq!(
        service.reclaim_runtimes(&immediately()).await,
        0,
        "后台命令未结算时不能回收，否则会连同用户的后台命令一起结束"
    );
    assert!(runtime.client.is_live());

    // 保护只有上限：超过上限仍无结算记录，说明记录已过期，不能让进程永久常驻。
    let expired = ReclaimPolicy {
        background_pin_max: Duration::ZERO,
        ..immediately()
    };
    assert_eq!(service.reclaim_runtimes(&expired).await, 1);
    assert!(!runtime.client.is_live());
}

#[tokio::test]
async fn session_lock_held_by_another_operation_skips_reclaim() {
    let (_dir, service, _auth, runtime) = audit_fixture(QUIET_FIXTURE, false, false).await;
    let lock = service.lock("antigravity-audit").await;
    let guard = lock.lock().await;
    assert_eq!(service.reclaim_runtimes(&immediately()).await, 0);
    assert!(runtime.client.is_live());
    drop(guard);
    assert_eq!(service.reclaim_runtimes(&immediately()).await, 1);
}

#[tokio::test]
async fn background_task_accepted_timer_and_child_pin_an_idle_parent_independently() {
    let (_dir, service, _auth, runtime) = audit_fixture(QUIET_FIXTURE, false, false).await;
    let id = "antigravity-audit";
    let now = elves_core::now_ms();
    {
        let mut saved = service.saved.lock().await;
        let c = saved.conversations.get_mut(id).unwrap();
        let mut turn = json!({"id":"turn-timer","status":"completed","items":[]});
        for frame in [
            json!({"sessionUpdate":"tool_call","toolCallId":"timer","title":"Run schedule","kind":"other",
                "status":"in_progress","rawInput":{"DurationSeconds":1800,"Prompt":"检查结果","TimerCondition":"any"}}),
            json!({"sessionUpdate":"tool_call_update","toolCallId":"timer","status":"completed"}),
        ] {
            projection::apply_session_update(&mut turn, &frame, now);
        }
        assert!(super::super::task_notices::has_pending_wait(
            &turn, "audit", now
        ));
        assert!(!super::super::task_notices::has_pending_wait(
            &turn,
            "audit",
            now + 1_860_001
        ));
        let mut inherited = turn.clone();
        inherited["_agyInheritedHistory"] = json!(true);
        assert!(!super::super::task_notices::has_pending_wait(
            &inherited, "audit", now
        ));
        c.turns = vec![turn].into();
        assert!(!c.active(), "原生定时器已登记但父轮已交回控制权");
    }
    assert!(
        service
            .enqueue_send_if_active(id, &json!({"prompt":"新消息"}))
            .await
            .unwrap()
            .is_none(),
        "父轮空闲时，新消息仍走普通直发，不因为定时器被扣在队列"
    );
    assert_eq!(service.reclaim_runtimes(&immediately()).await, 0);
    {
        let mut saved = service.saved.lock().await;
        let c = saved.conversations.get_mut(id).unwrap();
        c.turns[0]["items"][0]["backgroundStatus"] = json!("completed");
        c.turns[0]["items"].as_array_mut().unwrap().push(json!({
            "type":"collabAgentToolCall","source":"antigravity","tool":"spawn_agent","displayStatus":"active",
            "_agySubagentNativeId":"audit-child"}));
        assert!(!c.active(), "子代理等待同样不占用父轮");
    }
    assert_eq!(service.reclaim_runtimes(&immediately()).await, 0);
    service
        .saved
        .lock()
        .await
        .conversations
        .get_mut(id)
        .unwrap()
        .turns[0]["items"][1]["displayStatus"] = json!("completed");
    assert_eq!(service.reclaim_runtimes(&immediately()).await, 1);
    assert!(!runtime.client.is_live());
}

#[tokio::test]
async fn over_limit_closes_the_longest_idle_but_never_a_busy_session() {
    let (_dir, service, _auth, a) = audit_fixture(QUIET_FIXTURE, false, false).await;
    // 依次创建，保证空闲时长 a > b > c > d（每个进程的最后活动时间即创建时间）。
    tokio::time::sleep(Duration::from_millis(100)).await;
    let b = add_session(&service, "session-b", None).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    let c = add_session(&service, "session-c", None).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    let d = add_session(&service, "session-d", None).await;
    // b 正在执行：即使它比 c、d 更久没动静，也不能因为数量超限被关。
    {
        let mut saved = service.saved.lock().await;
        let conversation = saved.conversations.get_mut("session-b").unwrap();
        conversation.active_turn_id = Some("turn-b".into());
        conversation.turns =
            vec![json!({"id": "turn-b", "status": "inProgress", "items": []})].into();
    }
    let policy = ReclaimPolicy {
        idle_after: Duration::from_secs(3600),
        max_per_instance: 2,
        cap_min_idle: Duration::ZERO,
        ..ReclaimPolicy::default()
    };
    assert_eq!(service.reclaim_runtimes(&policy).await, 2);
    // 4 个进程、上限 2：从非忙的会话里按空闲最久的顺序关 a 和 c，保留忙的 b 和最新的 d。
    assert!(!a.client.is_live(), "空闲最久的 a 应被关闭");
    assert!(b.client.is_live(), "执行中的 b 不能被关闭");
    assert!(!c.client.is_live(), "其次空闲的 c 应被关闭");
    assert!(d.client.is_live(), "最新的 d 应保留");
    b.client.close().await;
    d.client.close().await;
}

#[tokio::test]
async fn limit_is_counted_per_instance() {
    let (_dir, service, _auth, a) = audit_fixture(QUIET_FIXTURE, false, false).await;
    let other = add_session(&service, "session-other", Some("other-distro")).await;
    let policy = ReclaimPolicy {
        idle_after: Duration::from_secs(3600),
        max_per_instance: 1,
        cap_min_idle: Duration::ZERO,
        ..ReclaimPolicy::default()
    };
    // 两个会话分属不同实例，各自没有超过上限 1。
    assert_eq!(service.reclaim_runtimes(&policy).await, 0);
    assert!(a.client.is_live() && other.client.is_live());
    a.client.close().await;
    other.client.close().await;
}

#[tokio::test]
async fn over_limit_waits_until_the_session_has_been_quiet_for_a_moment() {
    let (_dir, service, _auth, a) = audit_fixture(QUIET_FIXTURE, false, false).await;
    let b = add_session(&service, "session-b", None).await;
    let policy = ReclaimPolicy {
        idle_after: Duration::from_secs(3600),
        max_per_instance: 1,
        // 刚收发过帧（不足 1 分钟）的会话不因数量超限被关，避免刚收尾的会话被立刻关掉。
        cap_min_idle: Duration::from_secs(60),
        ..ReclaimPolicy::default()
    };
    assert_eq!(service.reclaim_runtimes(&policy).await, 0);
    assert!(a.client.is_live() && b.client.is_live());
    a.client.close().await;
    b.client.close().await;
}

#[test]
fn default_policy_matches_the_confirmed_parameters() {
    // 用户确认的默认值（2026-12-05）：空闲 5 分钟、每实例最多 8 个会话进程；后台命令保护上限 4 小时。
    // 用户确认（2026-12-28 OPT-046 决策 3B）：常态空闲热待机共享宿主上限收紧为单实例 4 个，超限安静门槛 30 秒。
    let policy = ReclaimPolicy::default();
    assert_eq!(policy.idle_after, Duration::from_secs(300));
    assert_eq!(policy.max_per_instance, 8);
    assert_eq!(policy.max_idle_standby_hosts_per_instance, 4);
    assert_eq!(policy.cap_min_idle, Duration::from_secs(30));
    assert_eq!(policy.background_pin_max, Duration::from_secs(4 * 60 * 60));
}

/// 为本地占用/回收窗口测试写入一条清空 WSL 信息的独立本地会话记录，并返回 `(thread_id, conv, inst_id)`。
async fn insert_local_test_conversation(
    service: &Arc<Antigravity>,
    native_id: &str,
) -> (String, super::super::conversation::Conversation, String) {
    let thread_id = format!("antigravity-{native_id}");
    let mut conv = service.saved.read_snapshot().conversations["antigravity-audit"].clone();
    conv.id = thread_id.clone();
    conv.native_id = native_id.into();
    conv.config.distribution.clear();
    conv.config.user.clear();
    let inst_id = conv.config.instance_id();
    service
        .saved
        .lock()
        .await
        .conversations
        .insert(thread_id.clone(), conv.clone());
    (thread_id, conv, inst_id)
}

/// 启动一个持有 `conversations/<native_id>.db` 句柄的假 `agy acp` 进程，等待句柄生效后挂载到 `service.runtimes`。
async fn spawn_db_holding_runtime(
    service: &Arc<Antigravity>,
    gemini_root: &std::path::Path,
    native_id: &str,
    thread_id: &str,
    script: &str,
) -> Arc<ActiveRuntime> {
    let db_path = gemini_root
        .join("antigravity-cli")
        .join("conversations")
        .join(format!("{native_id}.db"));
    std::fs::write(&db_path, b"sqlite-placeholder").unwrap();

    let command = build_node_piped_command(&["-e", script, db_path.to_str().unwrap()]);
    let (client, _channels) = AcpClient::spawn_command(command).await.unwrap();
    #[cfg(windows)]
    {
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        while !super::super::local_store::is_local_session_occupied(gemini_root, native_id) {
            assert!(
                std::time::Instant::now() < deadline,
                "测试子进程应打开 .db 句柄"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
    let runtime = Arc::new(ActiveRuntime::standalone(
        client,
        native_id.into(),
        None::<input_receipt::Source>,
        json!(null),
        false,
        false,
        false,
    ));
    service
        .runtimes
        .lock()
        .await
        .insert(thread_id.to_string(), runtime.clone());
    runtime
}

/// 合并侧栏并读取目标会话行上的 `externalWriter` 布尔值。
async fn sidebar_external_writer(
    service: &Arc<Antigravity>,
    inst_id: &str,
    thread_id: &str,
) -> serde_json::Value {
    let mut sidebar = json!({ "recent": [], "pinnedThreads": [], "projects": [] });
    service
        .merge_sidebar_instances(&mut sidebar, Some(&[inst_id.to_string()]))
        .await;
    sidebar["recent"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == thread_id)
        .unwrap()["externalWriter"]
        .clone()
}

async fn setup_detached_reclaim_gemini(
    create_presence: bool,
    create_convs: bool,
) -> (
    tempfile::TempDir,
    Arc<Antigravity>,
    tempfile::TempDir,
    std::path::PathBuf,
    std::path::PathBuf,
    std::path::PathBuf,
) {
    let (dir, service, _auth, initial_rt) = audit_fixture(QUIET_FIXTURE, false, false).await;
    initial_rt.client.close().await;
    service.runtimes.lock().await.clear();

    let gemini_dir = tempfile::tempdir().unwrap();
    let gemini_root = gemini_dir.path().join(".gemini");
    let presence_dir = gemini_root.join("antigravity-cli").join("presence");
    let convs_dir = gemini_root.join("antigravity-cli").join("conversations");
    if create_presence {
        std::fs::create_dir_all(&presence_dir).unwrap();
    }
    if create_convs {
        std::fs::create_dir_all(&convs_dir).unwrap();
    }
    *service.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());
    (
        dir,
        service,
        gemini_dir,
        gemini_root,
        presence_dir,
        convs_dir,
    )
}

#[tokio::test]
async fn reclaim_closing_window_never_reports_external_occupancy_and_detects_real_external_after_exit()
 {
    let (_dir, service, gemini_dir, gemini_root, presence_dir, _convs_dir) =
        setup_detached_reclaim_gemini(true, true).await;

    let native_id = "reclaim-window-native";
    let lock_path = presence_dir.join(format!("{native_id}.lock"));
    std::fs::write(&lock_path, b"").unwrap();
    let (thread_id, conv, inst_id) = insert_local_test_conversation(&service, native_id).await;
    let eof_marker = gemini_dir.path().join("reclaim-eof.flag");
    let release_marker = gemini_dir.path().join("reclaim-release.flag");
    let _release_guard = ReleaseSignalOnDrop(release_marker.clone());
    // 模拟真实 agy acp：持有 conversations/<id>.db 句柄，响应 session/close RPC 后接收 stdin EOF 并写就绪信号文件，
    // 等待测试主协程完成关闭窗口采样并写入放行信号文件后再关闭句柄并退出，彻底消除固定 220ms 退出与 RPC 超时竞态。
    let script = build_eof_gated_db_holder_script(&eof_marker, &release_marker);
    let runtime =
        spawn_db_holding_runtime(&service, &gemini_root, native_id, &thread_id, &script).await;

    let policy = ReclaimPolicy {
        idle_after: Duration::ZERO,
        graceful_wait: Duration::from_secs(10),
        ..ReclaimPolicy::default()
    };
    let reclaim_service = service.clone();
    let reclaim_task = tokio::spawn(async move { reclaim_service.reclaim_runtimes(&policy).await });

    // 1) 确定性等待子进程收到 stdin EOF：此时会话已从 runtimes 摘除、is_live()=false 且关闭租约生效，
    //    同时子进程仍被 release_marker 门控保持存活并握持 .db 句柄。
    wait_for_marker_file(
        &eof_marker,
        Duration::from_secs(5),
        "子进程应在超时前收到 stdin EOF 并进入关闭等待窗口",
        || {
            assert!(
                !reclaim_task.is_finished(),
                "未收到子进程退出信号前 reclaim_runtimes 不得提前结束"
            );
        },
    )
    .await;

    // 2) 在确定的关闭窗口内校验 detail / sidebar / external_occupancy_for：
    //    即使 runtimes 已摘除且 client.is_live() 已变为 false，自身关闭租约仍须保证绝不误报 externalWriter=true；
    //    同时无豁免的维护核对（exempt_thread_id = None）仍须保持 Occupied（Fail-Closed）。
    assert!(
        !reclaim_task.is_finished(),
        "放行子进程退出前 reclaim_runtimes 必须停留在关闭等待窗口"
    );
    assert!(
        !service.runtimes.lock().await.contains_key(&thread_id),
        "关闭窗口内会话应已从 runtimes 摘除"
    );
    assert!(
        !runtime.client.is_live(),
        "进入优雅关闭窗口后 client.is_live() 应已变为 false"
    );
    assert_eq!(
        service
            .external_occupancy_for(None, &conv.config, native_id)
            .await,
        super::super::ExternalOccupancy::Occupied,
        "关闭窗口内无豁免的维护核对仍须 Fail-Closed 视为占用"
    );
    let detail = service.detail_authorized(&thread_id, None).await.unwrap();
    assert_eq!(
        detail["thread"]["externalWriter"], false,
        "空闲回收关闭窗口内 detail_authorized 不得把自身退出中的 agy 误判为外部占用"
    );
    assert_eq!(
        sidebar_external_writer(&service, &inst_id, &thread_id).await,
        false,
        "空闲回收关闭窗口内 merge_sidebar_instances 不得把自身退出中的 agy 误判为外部占用"
    );

    // 3) 采样完成后放行子进程落盘退出，等待回收任务彻底结束。
    std::fs::write(&release_marker, b"release").unwrap();
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(5), reclaim_task)
            .await
            .expect("放行退出信号后回收任务应在超时前完成")
            .unwrap(),
        1
    );
    assert!(
        runtime.client.has_exited(),
        "回收任务返回后子进程必须已彻底完成 OS 退出"
    );

    // 回收彻底退出后：无外部占用时为 false；一旦外部真实锁住 presence/<id>.lock，立刻检出 true 并写诊断日志。
    let log_dir = tempfile::tempdir().unwrap();
    let log_path = log_dir.path().join("occupancy.jsonl");
    service.diagnostic_logger().set_path(Some(log_path.clone()));
    let free_detail = service.detail_authorized(&thread_id, None).await.unwrap();
    assert_eq!(free_detail["thread"]["externalWriter"], false);

    let ext_lock = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(&lock_path)
        .unwrap();
    ext_lock.lock().unwrap();
    let occupied_detail = service.detail_authorized(&thread_id, None).await.unwrap();
    assert_eq!(occupied_detail["thread"]["externalWriter"], true);
    assert_eq!(
        sidebar_external_writer(&service, &inst_id, &thread_id).await,
        true
    );
    let log_text = std::fs::read_to_string(&log_path).unwrap_or_default();
    assert!(
        log_text.contains("harness.antigravity_external_occupancy")
            && log_text.contains("\"hitKind\":\"presence_lock\""),
        "真实外部占用命中时应写入结构化诊断日志，实际日志：{log_text}"
    );
    ext_lock.unlock().unwrap();
    drop(ext_lock);

    let recovered_detail = service.detail_authorized(&thread_id, None).await.unwrap();
    assert_eq!(recovered_detail["thread"]["externalWriter"], false);
}

#[tokio::test]
async fn owned_session_lease_exempts_self_blocks_others_and_invalidates_read_cache() {
    let (_dir, service, _gemini_dir, _gemini_root, presence_dir, _convs_dir) =
        setup_detached_reclaim_gemini(true, false).await;

    let native_id = "sync-lease-native";
    let lock_path = presence_dir.join(format!("{native_id}.lock"));
    std::fs::write(&lock_path, b"").unwrap();
    let lock_file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(&lock_path)
        .unwrap();
    lock_file.lock().unwrap();

    let (thread_id, conv, inst_id) = insert_local_test_conversation(&service, native_id).await;

    // 预置一条过期的只读缓存项，验证登记与释放租约都会立刻失效缓存。
    service.read_occupancy_cache.lock().unwrap().insert(
        (inst_id.clone(), native_id.into()),
        (std::time::Instant::now(), true),
    );

    let lease = service
        .acquire_owned_session_lease(&inst_id, native_id, Some(&thread_id), "sync_discovered")
        .unwrap();
    assert!(
        !service
            .read_occupancy_cache
            .lock()
            .unwrap()
            .contains_key(&(inst_id.clone(), native_id.into())),
        "登记托管租约时须立即失效旧只读占用缓存"
    );
    // 本会话在持有过渡租约期间，即便磁盘锁被持有，详情与侧栏均须返回 externalWriter=false。
    assert_eq!(
        service.detail_authorized(&thread_id, None).await.unwrap()["thread"]["externalWriter"],
        false
    );
    assert_eq!(
        sidebar_external_writer(&service, &inst_id, &thread_id).await,
        false
    );

    // 其他会话或无豁免调用仍严格判定为 Occupied。
    assert_eq!(
        service
            .external_occupancy_for(Some("antigravity-other"), &conv.config, native_id)
            .await,
        super::super::ExternalOccupancy::Occupied
    );
    assert_eq!(
        service
            .external_occupancy_for(None, &conv.config, native_id)
            .await,
        super::super::ExternalOccupancy::Occupied
    );

    // 释放租约后若磁盘锁仍被外部持有，立刻恢复检出 externalWriter=true。
    service.read_occupancy_cache.lock().unwrap().insert(
        (inst_id.clone(), native_id.into()),
        (std::time::Instant::now(), false),
    );
    drop(lease);
    assert!(
        !service
            .read_occupancy_cache
            .lock()
            .unwrap()
            .contains_key(&(inst_id.clone(), native_id.into())),
        "释放托管租约时须立即失效只读占用缓存"
    );
    assert_eq!(
        service.detail_authorized(&thread_id, None).await.unwrap()["thread"]["externalWriter"],
        true
    );

    lock_file.unlock().unwrap();
}

#[tokio::test]
async fn wsl_read_occupancy_cache_never_overrides_live_runtime_or_cross_contaminates_threads() {
    let (_dir, service, _auth, rt_a) = audit_fixture(QUIET_FIXTURE, false, false).await;
    // 构造两条同 WSL 实例、指向相同 native_id 的会话，验证：
    // 1) 即使 read_occupancy_cache 中存在脏的 true，活着的 thread A 仍直接经 check_self_managed_occupancy 返回 false；
    // 2) thread B 查询返回 Occupied(other_runtime) 时绝不污染共享 read_occupancy_cache。
    let mut conv_a = service.conversation("antigravity-audit").await.unwrap();
    conv_a.config.distribution = "Ubuntu".into();
    conv_a.config.user = "tester".into();
    let inst_id = conv_a.config.instance_id();
    assert!(
        !conv_a.config.is_local(),
        "测试会话须为 WSL 实例以覆盖 WSL 缓存路径"
    );
    let mut conv_b = conv_a.clone();
    conv_b.id = "antigravity-audit-dup".into();
    {
        let mut saved = service.saved.lock().await;
        saved
            .conversations
            .insert(conv_a.id.clone(), conv_a.clone());
        saved
            .conversations
            .insert(conv_b.id.clone(), conv_b.clone());
    }

    service.read_occupancy_cache.lock().unwrap().insert(
        (inst_id.clone(), conv_a.native_id.clone()),
        (std::time::Instant::now(), true),
    );
    assert!(
        !service
            .is_externally_occupied_for_read(&conv_a, "detail")
            .await,
        "实时活跃 runtime 必须优先于 WSL 只读缓存，不得把自身活跃会话标为占用"
    );
    // 清空缓存后，用 thread B 查询：应识别为 other_runtime 返回 true，但不得写入共享缓存污染 thread A。
    service.read_occupancy_cache.lock().unwrap().clear();
    assert!(
        service
            .is_externally_occupied_for_read(&conv_b, "detail")
            .await,
        "同实例另一会话持有相同 native_id 时必须判定为 Occupied"
    );
    assert!(
        !service
            .read_occupancy_cache
            .lock()
            .unwrap()
            .contains_key(&(inst_id.clone(), conv_a.native_id.clone())),
        "other_runtime 命中不得写入共享 read_occupancy_cache"
    );

    // 验证代次递增：acquire / drop / invalidate 均推进 read_occupancy_cache_epoch。
    let epoch0 = service
        .read_occupancy_cache_epoch
        .load(std::sync::atomic::Ordering::Acquire);
    let lease = service
        .acquire_owned_session_lease(&inst_id, &conv_a.native_id, Some(&conv_a.id), "test")
        .unwrap();
    let epoch1 = service
        .read_occupancy_cache_epoch
        .load(std::sync::atomic::Ordering::Acquire);
    assert!(epoch1 > epoch0, "登记租约必须推进缓存代次");
    drop(lease);
    let epoch2 = service
        .read_occupancy_cache_epoch
        .load(std::sync::atomic::Ordering::Acquire);
    assert!(epoch2 > epoch1, "释放租约必须推进缓存代次");

    rt_a.client.close().await;
}

#[tokio::test]
async fn priority_clear_rows_projects_requested_threads_and_side_attention_without_occupancy() {
    use crate::antigravity::{SideConversationState, acp};
    let (_dir, service, _auth, initial_rt) = audit_fixture(QUIET_FIXTURE, false, false).await;
    initial_rt.client.close().await;
    service.runtimes.lock().await.clear();

    let (main_id, inst_id) = {
        let mut saved = service.saved.lock().await;
        let main = saved.conversations.values_mut().next().unwrap();
        main.unread = false;
        main.config = acp::EnvConfig {
            distribution: "NonExistentWslDistro".into(),
            user: "tester".into(),
            executable: "/usr/bin/agy".into(),
        };
        let inst = main.config.instance_id();
        let main_id = main.id.clone();
        let mut side = main.clone();
        side.id = "antigravity-side-unread".into();
        side.unread = true;
        side.side = Some(SideConversationState {
            parent_id: main_id.clone(),
            parent_native_id: None,
            ephemeral: false,
            anchor_user_turns: None,
            boundary_injected: true,
            fork_parent_latest_turn_ms: None,
            forked_at_ms: 1,
            closed: false,
            expired: false,
            idle_released: false,
            idle_release_unknown: false,
            native_cleaned: false,
            initial_title_applied: false,
            default_title_fallback: None,
        });
        saved.conversations.insert(side.id.clone(), side);
        saved.publish_now();
        (main_id, inst)
    };

    let requested = std::collections::HashSet::from([main_id.as_str()]);
    // 实例已启用时返回目标主会话及其未读侧边的 sideThreadAttention（即使配置为不可达 WSL，也不触发 WSL 占用探测）。
    let rows = service
        .priority_clear_rows(Some(&[inst_id.clone()]), &requested)
        .await;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["id"], main_id);
    assert_eq!(rows[0]["hasUnreadTurn"], false);
    assert_eq!(rows[0]["sideThreadAttention"]["unread"], true);

    // 实例未启用时不返回该会话，与 merge_sidebar_instances 过滤口径一致。
    let filtered = service
        .priority_clear_rows(Some(&["antigravity:local".into()]), &requested)
        .await;
    assert!(filtered.is_empty());
}

#[tokio::test]
async fn sidebar_wsl_occupancy_cache_serves_fresh_entry_and_invalidates_on_epoch_bump() {
    use crate::antigravity::{SidebarWslOccupancyCacheEntry, acp};
    use std::collections::HashMap;
    use std::time::Instant;
    let (_dir, service, _auth, initial_rt) = audit_fixture(QUIET_FIXTURE, false, false).await;
    initial_rt.client.close().await;
    service.runtimes.lock().await.clear();

    let wsl_cfg = acp::EnvConfig {
        distribution: "FakeWslDistroForCache".into(),
        user: "tester".into(),
        executable: "/usr/bin/agy".into(),
    };
    let inst_id = wsl_cfg.instance_id();
    let native_id = "12345678-1234-4123-8123-123456789abc".to_string();
    let epoch0 = service
        .read_occupancy_cache_epoch
        .load(std::sync::atomic::Ordering::Acquire);
    service.sidebar_wsl_occupancy_cache.lock().unwrap().insert(
        inst_id.clone(),
        SidebarWslOccupancyCacheEntry {
            checked_at: Instant::now(),
            epoch: epoch0,
            states: HashMap::from([(native_id.clone(), Some("wsl_proc_fd"))]),
        },
    );

    let hit = service
        .sidebar_wsl_occupancy_for_instance(&inst_id, &wsl_cfg, &[native_id.clone()], epoch0)
        .await;
    assert_eq!(
        hit.get(&native_id).copied().flatten(),
        Some("wsl_proc_fd"),
        "新鲜且代次一致的侧栏 WSL 占用缓存必须直接命中，不重新冷启 wsl.exe"
    );

    // 调用 invalidate_read_occupancy_cache 必须同时清除侧栏 WSL 缓存并推进代次。
    service.invalidate_read_occupancy_cache(&inst_id, &native_id);
    assert!(
        !service
            .sidebar_wsl_occupancy_cache
            .lock()
            .unwrap()
            .contains_key(&inst_id),
        "失效读缓存时必须同步清除同实例侧栏 WSL 占用缓存"
    );
    let epoch1 = service
        .read_occupancy_cache_epoch
        .load(std::sync::atomic::Ordering::Acquire);
    assert!(epoch1 > epoch0);
}

#[tokio::test]
async fn cancelling_close_future_keeps_closing_lease_until_child_exits() {
    let (_dir, service, gemini_dir, gemini_root, _presence_dir, _convs_dir) =
        setup_detached_reclaim_gemini(false, true).await;

    let native_id = "cancel-close-native";
    let (thread_id, _conv, inst_id) = insert_local_test_conversation(&service, native_id).await;
    let eof_marker = gemini_dir.path().join("cancel-close-eof.flag");
    let release_marker = gemini_dir.path().join("cancel-close-release.flag");
    let _release_guard = ReleaseSignalOnDrop(release_marker.clone());
    // 用双标记文件门控子进程退出时机：收到 stdin EOF 后先落盘 eofFlag 并保持 .db 句柄打开，
    // 待测试确认外层 JoinHandle 丢弃后仍持有自身关闭租约且 externalWriter==false，再写入 releaseFlag 放行退出。
    let script = build_eof_gated_db_holder_script(&eof_marker, &release_marker);
    let runtime =
        spawn_db_holding_runtime(&service, &gemini_root, native_id, &thread_id, &script).await;

    let (rt, lease) = {
        let mut runtimes = service.runtimes.lock().await;
        service
            .remove_runtime_with_closing_lease(
                &mut runtimes,
                &thread_id,
                &inst_id,
                Some(&runtime),
                "cancel_test",
            )
            .unwrap()
    };
    // 启动不可取消关闭任务，并立即丢弃外层 JoinHandle（模拟 HTTP 断连取消 Future）
    let handle = super::super::spawn_close_runtime_with_lease(
        service.acp_pool.clone(),
        rt,
        lease,
        super::super::CloseRuntimeMode::SessionCloseThenGraceful(Duration::from_secs(10)),
    );
    drop(handle);

    // 1) 确定性等待后台关闭任务触发子进程 stdin EOF，此时子进程仍受 releaseFlag 门控并握持 .db 句柄。
    wait_for_marker_file(
        &eof_marker,
        Duration::from_secs(5),
        "丢弃外层 JoinHandle 后后台关闭任务应在超时前关闭子进程 stdin",
        || {},
    )
    .await;
    #[cfg(windows)]
    assert!(
        super::super::local_store::is_local_session_occupied(&gemini_root, native_id),
        "放行退出前子进程必须仍握持 .db 句柄，确保关闭中豁免校验实际发生"
    );
    assert_eq!(
        service
            .owned_sessions
            .check(Some(&thread_id), &inst_id, native_id),
        super::super::OwnedSessionCheck::OwnedByExempt,
        "放行退出前后台关闭任务必须继续持有自身关闭租约"
    );
    assert_eq!(
        service.detail_authorized(&thread_id, None).await.unwrap()["thread"]["externalWriter"],
        false,
        "外层关闭 Future 被取消后，子进程退出前必须持续豁免不误报 externalWriter=true"
    );

    // 2) 放行子进程退出，并沿用确定性轮询等待后台关闭任务彻底释放租约与文件句柄。
    std::fs::write(&release_marker, b"release").unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(4);
    loop {
        assert_eq!(
            service.detail_authorized(&thread_id, None).await.unwrap()["thread"]["externalWriter"],
            false,
            "外层关闭 Future 被取消后，后台关闭任务仍须持租约豁免直到子进程退出"
        );
        let unowned = service
            .owned_sessions
            .check(Some(&thread_id), &inst_id, native_id)
            == super::super::OwnedSessionCheck::Unowned;
        let disk_free =
            !super::super::local_store::is_local_session_occupied(&gemini_root, native_id);
        if unowned && disk_free {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "取消外层 Future 后后台关闭任务未按期退出子进程并释放租约"
        );
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
}

async fn setup_clean_shared_host_service() -> (tempfile::TempDir, Arc<Antigravity>) {
    let (dir, service, _auth, initial_rt) = audit_fixture(QUIET_FIXTURE, false, false).await;
    initial_rt.client.close().await;
    service.runtimes.lock().await.clear();
    (dir, service)
}

/// 启动一个支持响应 `session/close` 且在 stdin 关闭后正常退出的共享多路复用测试宿主，
/// 并将其与指定会话列表挂载进 `service.acp_pool` 和 `service.runtimes`。
async fn spawn_shared_host_with_sessions(
    service: &Arc<Antigravity>,
    cwd: &str,
    sessions: &[(&str, bool)],
) -> (
    Arc<super::super::acp_pool::AcpHost>,
    Vec<(String, Arc<ActiveRuntime>)>,
) {
    let command = build_node_piped_command(&[
        "-e",
        "const rl=require('readline'); rl.createInterface({input:process.stdin}).on('line',l=>{try{const q=JSON.parse(l); if(q.id!=null) console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{}}));}catch{}}); process.stdin.on('end', () => process.exit(0));",
    ]);
    let client = AcpClient::spawn_command_multiplexed(command).await.unwrap();
    let base_conv = service.saved.read_snapshot().conversations["antigravity-audit"].clone();
    let host_key = super::super::acp_pool::HostKey::new(&base_conv.config, cwd, false, None, None);
    let bundle = super::super::acp_pool::ReadyHostBundle {
        key: host_key.clone(),
        client,
        init: json!(null),
        auth: json!(null),
        gemini_root: None,
        account: None,
    };
    let mut out = Vec::new();
    let mut host_ref: Option<Arc<super::super::acp_pool::AcpHost>> = None;
    let mut pending_bundle = Some(bundle);
    for &(sid, active) in sessions {
        let tid = format!("antigravity-{sid}");
        let (res, _) = service
            .acp_pool
            .acquire_or_spawn(host_key.clone(), None, pending_bundle.take(), || async {
                unreachable!("共享宿主已就绪不应再次 spawn")
            })
            .await
            .unwrap();
        let attached = res.host().client.attach_session(sid);
        let host = res.commit_with_token(sid, &tid, attached.attach_token);
        host_ref = Some(host.clone());
        let rt = Arc::new(ActiveRuntime {
            client: host.client.clone(),
            host: Some(host.clone()),
            attach_token: attached.attach_token,
            order: attached.order,
            last_activity_ms: attached.last_activity_ms,
            native_session_id: sid.into(),
            receipt_source: None,
            initialize_result: json!(null),
            supports_image: false,
            supports_audio: false,
            supports_embedded_context: false,
            supports_steering: false,
            dangerously_skip_permissions: false,
            active_acp_mode: std::sync::RwLock::new("default".into()),
        });
        let mut conv = base_conv.clone();
        conv.id = tid.clone();
        conv.native_id = sid.into();
        conv.cwd = cwd.into();
        if active {
            conv.active_turn_id = Some(format!("turn-{sid}"));
            conv.turns =
                vec![json!({"id": format!("turn-{sid}"), "status": "inProgress", "items": []})]
                    .into();
        } else {
            conv.active_turn_id = None;
            conv.turns.clear();
        }
        service
            .saved
            .lock()
            .await
            .conversations
            .insert(tid.clone(), conv);
        service
            .runtimes
            .lock()
            .await
            .insert(tid.clone(), rt.clone());
        out.push((tid, rt));
    }
    (host_ref.unwrap(), out)
}

#[tokio::test]
async fn shared_host_two_stage_reclaim_detaches_idle_session_without_killing_busy_sibling_and_closes_empty_host()
 {
    let (_dir, service) = setup_clean_shared_host_service().await;
    let (host, rts) = spawn_shared_host_with_sessions(
        &service,
        "e:\\shared-reclaim-proj",
        &[("shared-idle-a", false), ("shared-busy-b", true)],
    )
    .await;
    let (tid_a, rt_a) = &rts[0];
    let (tid_b, rt_b) = &rts[1];
    // 将 A 的会话级活动时间拨早，确保满足 60ms 空闲窗口；B 正在执行中。
    // 设为 10 分钟前：超过 5 分钟常规空闲阈值，但远小于 4 小时后台命令保护上限。
    rt_a.last_activity_ms.store(
        elves_core::now_ms().saturating_sub(10 * 60 * 1000),
        std::sync::atomic::Ordering::Relaxed,
    );

    let policy = ReclaimPolicy {
        idle_after: Duration::from_millis(60),
        cap_min_idle: Duration::ZERO,
        graceful_wait: Duration::from_secs(3),
        ..ReclaimPolicy::default()
    };

    // 1) 阶段 1 只分离空闲会话 A，绝不能关闭仍在跑 B 的共享宿主。
    let reclaimed_1 = service.reclaim_runtimes(&policy).await;
    assert_eq!(reclaimed_1, 1);
    assert!(!service.runtimes.lock().await.contains_key(tid_a));
    assert!(service.runtimes.lock().await.contains_key(tid_b));
    assert!(
        host.client.is_live(),
        "同宿主有忙会话 B 时宿主进程必须保持存活"
    );
    assert_eq!(host.active_session_count(), 1);
    assert!(host.holds_idle_native_handle("shared-idle-a"));

    // 2) B 结束执行并变为空闲满 60ms：先执行阶段 1 分离 B，宿主刚归零尚未满 60ms 热待机窗口，因此仍存活。
    {
        let mut saved = service.saved.lock().await;
        let conv_b = saved.conversations.get_mut(tid_b).unwrap();
        conv_b.active_turn_id = None;
        conv_b.turns.clear();
    }
    rt_b.last_activity_ms
        .store(0, std::sync::atomic::Ordering::Relaxed);
    let reclaimed_2 = service.reclaim_runtimes(&policy).await;
    assert_eq!(reclaimed_2, 1, "本轮应只分离 B，宿主刚空置尚未满热待机期");
    assert!(service.runtimes.lock().await.is_empty());
    assert!(host.is_empty());
    assert!(host.client.is_live(), "Active 宿主刚归零应先保留热待机窗口");

    // 3) 热待机期满（即使 self.runtimes 为空），阶段 2 仍须扫描并优雅退出整棵宿主进程树。
    tokio::time::sleep(Duration::from_millis(80)).await;
    let reclaimed_3 = service.reclaim_runtimes(&policy).await;
    assert_eq!(reclaimed_3, 1, "热待机期满后阶段 2 应关闭空置 Active 宿主");
    assert!(
        !host.client.is_live(),
        "空置期满的 Active 宿主必须已优雅退出"
    );
}

#[tokio::test]
async fn shared_host_pinned_background_command_drains_host_and_draining_empty_closes_immediately() {
    let (_dir, service) = setup_clean_shared_host_service().await;
    let (host, rts) = spawn_shared_host_with_sessions(
        &service,
        "e:\\shared-pinned-proj",
        &[("shared-pin-a", false)],
    )
    .await;
    let (tid_a, rt_a) = &rts[0];
    {
        let mut saved = service.saved.lock().await;
        let conv = saved.conversations.get_mut(tid_a).unwrap();
        conv.turns = vec![json!({
            "id": "turn-pin",
            "status": "completed",
            "items": [{
                "type": "commandExecution",
                "backgroundTaskId": "shared-pin-a/task-1",
                "backgroundStatus": "unknown",
            }],
        })]
        .into();
    }
    // 设为 10 分钟前：超过 5 分钟常规空闲阈值，但远小于 4 小时后台命令保护上限。
    rt_a.last_activity_ms.store(
        elves_core::now_ms().saturating_sub(10 * 60 * 1000),
        std::sync::atomic::Ordering::Relaxed,
    );

    // 1) 未结算后台命令受保护不被分离，同时将所在 Active 共享宿主标为 Draining 避免新会话粘连。
    let policy = ReclaimPolicy {
        idle_after: Duration::from_secs(600),
        background_pin_max: Duration::from_secs(4 * 60 * 60),
        graceful_wait: Duration::from_secs(3),
        ..ReclaimPolicy::default()
    };
    assert_eq!(service.reclaim_runtimes(&policy).await, 0);
    assert!(host.client.is_live());
    assert_eq!(
        host.state(),
        super::super::acp_pool::HostState::Draining,
        "带未结算后台命令的会话必须触发其 Active 共享宿主转 Draining"
    );

    // 2) 保护期满后分离会话，Draining 宿主归零无需等 600s 热待机窗口，立刻优雅退出。
    let expired = ReclaimPolicy {
        background_pin_max: Duration::ZERO,
        ..policy
    };
    let _ = service.reclaim_runtimes(&expired).await;
    let mut exited = host.client.exited_watch();
    tokio::time::timeout(Duration::from_secs(3), async {
        while !*exited.borrow_and_update() {
            if exited.changed().await.is_err() {
                break;
            }
        }
    })
    .await
    .expect("Draining 宿主活跃归零后应立即退出，不得等待 600s 热待机");
}

#[tokio::test]
async fn stopped_wsl_skips_antigravity_discovery_and_sidebar_occupancy_without_wakeup() {
    use crate::antigravity::acp;

    let (_dir, service, _auth, initial_rt) = audit_fixture(QUIET_FIXTURE, false, false).await;
    initial_rt.client.close().await;
    service.runtimes.lock().await.clear();

    // 显式注入空的运行中 WSL 列表：模拟目标发行版处于 Stopped 状态。
    *service.test_running_wsl.lock().unwrap() = Some(Vec::new());
    let wsl_cfg = acp::EnvConfig {
        distribution: "StoppedFakeWslDistro".into(),
        user: "elves-test".into(),
        executable: "/home/elves-test/.local/bin/agy".into(),
    };
    let inst_id = wsl_cfg.instance_id();
    let sidebar = json!({"recent":[],"pinnedThreads":[],"projects":[]});

    let changed = service
        .discover_in_and_notify(&wsl_cfg, &sidebar)
        .await
        .expect("已停止 WSL 跳过发现不应返回错误");
    assert!(!changed);
    assert!(
        service.last_discovery_error(&inst_id).await.is_none(),
        "已停止 WSL 静默跳过不得向侧栏写入错误提示"
    );
    assert!(
        !service.should_schedule_discovery(&inst_id).await,
        "跳过后应进入短冷却窗口，避免高频侧栏刷新反复加锁检查"
    );

    let native_id = "12345678-1234-4123-8123-123456789abc".to_string();
    let epoch = service
        .read_occupancy_cache_epoch
        .load(std::sync::atomic::Ordering::Acquire);
    let states = service
        .sidebar_wsl_occupancy_for_instance(&inst_id, &wsl_cfg, &[native_id.clone()], epoch)
        .await;
    assert_eq!(
        states.get(&native_id),
        Some(&None),
        "已停止 WSL 外部占用查询必须直接短路返回未占用，绝不拉起 wsl.exe python3"
    );
}

#[tokio::test]
async fn reclaim_closes_warm_only_host_after_short_warm_idle_and_keeps_used_host_for_normal_idle() {
    let (_dir, service, _auth, rt) = audit_fixture(QUIET_FIXTURE, false, false).await;
    // 移除 fixture 独立的非池化 runtime，聚焦测试阶段 2 的共享宿主回收差异。
    service.runtimes.lock().await.clear();
    rt.client.close().await;

    let make_bundle = |k: super::super::acp_pool::HostKey| async move {
        Ok(super::super::acp_pool::ReadyHostBundle {
            key: k,
            client: spawn_quiet_node_client().await,
            init: json!(null),
            auth: json!(null),
            gemini_root: None,
            account: None,
        })
    };

    let warm_key = super::super::acp_pool::HostKey {
        instance_id: "antigravity:local".into(),
        executable: "agy".into(),
        cwd_key: "e:\\warm-only".into(),
        dangerously_skip_permissions: false,
        app_data_dir: None,
        auto_compact_override: None,
    };
    let used_key = super::super::acp_pool::HostKey {
        cwd_key: "e:\\used-normal".into(),
        ..warm_key.clone()
    };

    // 1) 仅预热、未挂载过会话的宿主（warm_only=true）。
    let warm_res = service
        .acp_pool
        .warm_host_if_absent(warm_key.clone(), "", None, || make_bundle(warm_key.clone()))
        .await
        .unwrap();
    assert_eq!(warm_res, super::super::acp_pool::WarmHostResult::Warmed);

    // 2) 曾挂载过会话随后解绑空置的普通宿主（warm_only=false）。
    let (res, _) = service
        .acp_pool
        .acquire_or_spawn_for_session(used_key.clone(), None, None, None, || {
            make_bundle(used_key.clone())
        })
        .await
        .unwrap();
    let used_host = res.commit_with_token("nid-used", "t-used", 1);
    service
        .acp_pool
        .detach_session_with_token(&used_host, "nid-used", Some(1), true);
    assert!(!used_host.is_warm_only());

    tokio::time::sleep(Duration::from_millis(30)).await;
    let short_warm_policy = ReclaimPolicy {
        idle_after: Duration::from_secs(300),
        warm_idle_after: Duration::from_millis(15),
        ..ReclaimPolicy::default()
    };
    let reclaimed = service.reclaim_runtimes(&short_warm_policy).await;
    assert_eq!(
        reclaimed, 1,
        "只应回收超时的 warm_only 宿主，保留普通热待机宿主"
    );

    let remaining = service.acp_pool.snapshot_live_hosts();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].id, used_host.id);
    assert!(used_host.client.is_live());

    service.acp_pool.shutdown_all(Duration::from_secs(2)).await;
}

#[tokio::test]
async fn agy_016_reclaim_flushes_unmirrored_dirty_turns_before_detaching_idle_runtime() {
    let (dir, service, _auth, _runtime) = audit_fixture(QUIET_FIXTURE, false, false).await;
    let id = "antigravity-audit";
    let start_ms = crate::antigravity::now_ms();
    {
        let mut saved = service.saved.lock().await;
        let c = saved.conversations.get_mut(id).unwrap();
        c.turns = vec![json!({
            "id": "agy-turn-reclaim-1",
            "status": "completed",
            "turnStartedAtMs": start_ms,
            "items": [{
                "id": "u-reclaim-1",
                "type": "userMessage",
                "sentAtMs": start_ms,
                "content": [{ "type": "text", "text": "回收前测试" }]
            }]
        })]
        .into();
        service.persist_locked(&mut saved, Some(id)).await.unwrap();
    }

    // 模拟空闲会话内存轮次残留尚未镜像到 SQLite 的尾帧回复（不调用 persist_locked）。
    {
        let mut saved = service.saved.lock().await;
        let c = saved.conversations.get_mut(id).unwrap();
        if let Some(items) = c.turns[0]["items"].as_array_mut() {
            items.push(json!({
                "id": "agy-msg-unmirrored-tail",
                "type": "agentMessage",
                "status": "completed",
                "text": "回收前未刷盘的残留尾帧"
            }));
        }
        assert!(
            c.turns.has_unmirrored_dirty(),
            "前置条件：内存中必须存在未镜像脏轮次"
        );
    }

    let reclaimed = service.reclaim_runtimes(&immediately()).await;
    assert_eq!(reclaimed, 1, "空闲会话应被正常回收解绑");
    assert!(
        !service
            .saved
            .read_snapshot()
            .conversations
            .get(id)
            .unwrap()
            .turns
            .has_unmirrored_dirty(),
        "回收解绑前必须刷清未镜像脏轮次"
    );

    let reopened = Antigravity::open_for_test(dir.path()).unwrap();
    let history = reopened
        .history_authorized(&json!({ "threadId": id }), None)
        .await
        .unwrap();
    let items = history["data"][0]["items"].as_array().unwrap();
    assert!(
        items
            .iter()
            .any(|it| it["id"] == "agy-msg-unmirrored-tail"
                && it["text"] == "回收前未刷盘的残留尾帧"),
        "重开 SQLite 后必须能读到回收前刷清的残留尾帧，实际: {items:?}"
    );
}

fn build_standby_cap_fake_acp_js() -> &'static str {
    r#"
const rl = require('readline').createInterface({ input: process.stdin });
function reply(id, result) {
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
}
rl.on('line', (line) => {
  let q;
  try { q = JSON.parse(line); } catch { return; }
  if (q.id === undefined) return;
  if (q.method === 'initialize') {
    reply(q.id, {
      protocolVersion: 1,
      agentCapabilities: { sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, fork: {} } },
      agentInfo: { name: 'Antigravity ACP Server', version: '1.5.25' },
    });
    return;
  }
  if (q.method === 'session/list') {
    reply(q.id, { sessions: [] });
    return;
  }
  if (q.method === 'authenticate') {
    reply(q.id, {});
    return;
  }
  if (q.method === 'session/new') {
    reply(q.id, { sessionId: 'new-' + Date.now() + '-' + Math.random().toString(16).slice(2) });
    return;
  }
  if (q.method === 'session/resume' || q.method === 'session/load') {
    reply(q.id, { sessionId: q.params.sessionId });
    return;
  }
  reply(q.id, {});
});
process.stdin.on('end', () => process.exit(0));
"#
}

async fn insert_fake_local_project_conversation(
    service: &Arc<Antigravity>,
    fake_exe: &std::path::Path,
    project_dir: &std::path::Path,
    sid: &str,
) -> super::super::conversation::Conversation {
    std::fs::create_dir_all(project_dir).unwrap();
    let tid = format!("antigravity-{sid}");
    let mut conv = service.saved.read_snapshot().conversations["antigravity-audit"].clone();
    conv.id = tid.clone();
    conv.native_id = sid.into();
    conv.config.distribution.clear();
    conv.config.user.clear();
    conv.config.executable = fake_exe.to_string_lossy().into_owned();
    conv.cwd = project_dir.to_string_lossy().into_owned();
    conv.linux_cwd.clear();
    conv.active_turn_id = None;
    conv.turns.clear();
    service
        .saved
        .lock()
        .await
        .conversations
        .insert(tid, conv.clone());
    conv
}

fn backdate_runtime_idle(rt: &ActiveRuntime, age_secs: u64) {
    rt.last_activity_ms.store(
        elves_core::now_ms().saturating_sub(age_secs * 1000),
        std::sync::atomic::Ordering::Relaxed,
    );
}

#[tokio::test]
async fn standby_host_cap_converges_six_idle_projects_to_four_after_30s_and_zero_after_5min() {
    let (_dir, service) = setup_clean_shared_host_service().await;
    let default_policy = ReclaimPolicy::default();

    // 同实例下为 6 个不同项目各挂 1 个空闲共享 Active 宿主（会话总数 6 <= 8，但宿主数 6 > 4）。
    let mut hosts = Vec::new();
    let mut rts = Vec::new();
    for i in 1..=6usize {
        let cwd = format!("e:\\standby-six-proj-{i}");
        let sid = format!("standby-six-{i}");
        let (host, mut attached) =
            spawn_shared_host_with_sessions(&service, &cwd, &[(&sid, false)]).await;
        let (tid, rt) = attached.pop().unwrap();
        // 初始仅安静 10s（< 30s 门槛）：不得因超限被误踢。
        backdate_runtime_idle(&rt, 10);
        hosts.push(host);
        rts.push((tid, rt));
    }
    assert_eq!(service.acp_pool.snapshot_live_hosts().len(), 6);
    assert_eq!(
        service.reclaim_runtimes(&default_policy).await,
        0,
        "刚激活 < 30s 的 6 个不同项目宿主不得被误回收"
    );
    assert_eq!(service.acp_pool.snapshot_live_hosts().len(), 6);

    // 将 6 个项目拨早为安静 90s/80s/70s/60s/50s/40s（均 >= 30s 且 < 5 分钟）：
    // 默认策略必须确定性关闭最久空闲的 2 个宿主（proj-1、proj-2），收敛回 <= 4 个宿主。
    for (idx, (_, rt)) in rts.iter().enumerate() {
        backdate_runtime_idle(rt, 90 - (idx as u64) * 10);
    }
    let reclaimed_30s = service.reclaim_runtimes(&default_policy).await;
    assert_eq!(
        reclaimed_30s, 2,
        "6 个空闲满 30s 项目应精准回收最久空闲的 2 个宿主"
    );
    assert_eq!(
        service.acp_pool.snapshot_live_hosts().len(),
        4,
        "空闲满 30s 后同实例存活宿主必须收敛至 <= 4"
    );
    assert!(
        hosts[0].client.has_exited() && hosts[1].client.has_exited(),
        "最久空闲的 proj-1 与 proj-2 宿主必须已优雅退出"
    );
    for idx in 2..6 {
        assert!(
            hosts[idx].client.is_live(),
            "较新的 proj-{} 宿主应保留在 4 个热待机配额内",
            idx + 1
        );
    }

    // 满 5 分钟（>= 300s）：先由阶段 1 分离剩余 4 个会话，随后空置满 5 分钟由阶段 2 收敛归零至 0 个宿主。
    for idx in 2..6 {
        backdate_runtime_idle(&rts[idx].1, 360);
    }
    let detached_5m = service.reclaim_runtimes(&default_policy).await;
    assert_eq!(detached_5m, 4, "满 5 分钟应分离剩余 4 个空闲会话");
    assert!(service.runtimes.lock().await.is_empty());
    for idx in 2..6 {
        hosts[idx].backdate_empty_since_for_test(Duration::from_secs(360));
    }
    let closed_zero = service.reclaim_runtimes(&default_policy).await;
    assert_eq!(
        closed_zero, 4,
        "空置满 5 分钟后剩余 4 个热待机宿主应全部退出"
    );
    assert_eq!(
        service.acp_pool.snapshot_live_hosts().len(),
        0,
        "满 5 分钟后应彻底收敛至 0 个宿主"
    );
}

async fn setup_standby_cap_fake_env(
    wrapper_name: &str,
) -> (
    tempfile::TempDir,
    Arc<Antigravity>,
    tempfile::TempDir,
    std::path::PathBuf,
) {
    let (dir, service) = setup_clean_shared_host_service().await;
    let workspace_dir = tempfile::tempdir().unwrap();
    let fake_exe = super::super::tests::write_fake_node_wrapper(
        workspace_dir.path(),
        wrapper_name,
        build_standby_cap_fake_acp_js(),
    );
    (dir, service, workspace_dir, fake_exe)
}

#[tokio::test]
async fn standby_host_cap_allows_six_concurrent_busy_and_pinned_projects_without_503_then_converges_to_zero()
 {
    let (_dir, service, workspace_dir, fake_exe) =
        setup_standby_cap_fake_env("fake-standby-cap-agy").await;

    // 依次为 6 个不同项目经真实 ensure_runtime / acquire_shared_host 拉起 6 个不同 HostKey 宿主：
    // 前 3 个处于 busy 执行中，后 3 个持有未结算后台任务（pinned）。
    let mut tids = Vec::new();
    let mut hosts = Vec::new();
    let mut rts = Vec::new();
    for i in 1..=6usize {
        let proj = workspace_dir.path().join(format!("busy-pin-proj-{i}"));
        let sid = format!("busy-pin-{i}");
        let conv = insert_fake_local_project_conversation(&service, &fake_exe, &proj, &sid).await;
        let (rt, _) = service
            .ensure_runtime(&conv, false)
            .await
            .unwrap_or_else(|err| {
                panic!("第 {i} 个并发项目严禁因宿主上限返回 503 或错误，实得：{err:#}")
            });
        let host = rt.host.clone().expect("应挂载共享宿主");
        {
            let mut saved = service.saved.lock().await;
            let c = saved.conversations.get_mut(&conv.id).unwrap();
            if i <= 3 {
                c.active_turn_id = Some(format!("turn-busy-{i}"));
                c.turns = vec![json!({
                    "id": format!("turn-busy-{i}"),
                    "status": "inProgress",
                    "items": []
                })]
                .into();
            } else {
                c.active_turn_id = None;
                c.turns = vec![json!({
                    "id": format!("turn-pin-{i}"),
                    "status": "completed",
                    "items": [{
                        "type": "commandExecution",
                        "backgroundTaskId": format!("{sid}/task-{i}"),
                        "backgroundStatus": "unknown"
                    }]
                })]
                .into();
            }
        }
        // 故意拨早活动时间满 60s，确认 busy 与 pinned 均受绝对保护。
        backdate_runtime_idle(&rt, 60);
        tids.push(conv.id);
        hosts.push(host);
        rts.push(rt);
    }

    assert_eq!(
        service.acp_pool.snapshot_live_hosts().len(),
        6,
        "6 个并发 busy/pinned 项目必须全部放行，0 次 503"
    );

    // 并发活跃/受保护期间调用默认回收：绝不误踢任何一个宿主。
    let default_policy = ReclaimPolicy::default();
    assert_eq!(
        service.reclaim_runtimes(&default_policy).await,
        0,
        "6 个 busy/pinned 宿主在运行与后台保护期内必须 0 误踢"
    );
    assert_eq!(service.acp_pool.snapshot_live_hosts().len(), 6);

    // 全部轮次与后台任务结束后：刚安静 < 30s 不误踢；满 30s 自动收敛至 <= 4；满 5 分钟收敛至 0。
    {
        let mut saved = service.saved.lock().await;
        for tid in &tids {
            let c = saved.conversations.get_mut(tid).unwrap();
            c.active_turn_id = None;
            c.turns.clear();
        }
    }
    for rt in &rts {
        backdate_runtime_idle(rt, 5);
    }
    assert_eq!(service.reclaim_runtimes(&default_policy).await, 0);
    assert_eq!(service.acp_pool.snapshot_live_hosts().len(), 6);

    for (idx, rt) in rts.iter().enumerate() {
        backdate_runtime_idle(rt, 100 - (idx as u64) * 10);
    }
    let reclaimed_30s = service.reclaim_runtimes(&default_policy).await;
    assert_eq!(reclaimed_30s, 2, "全部转空闲满 30s 后应自动收敛回 4 个宿主");
    assert_eq!(service.acp_pool.snapshot_live_hosts().len(), 4);

    for rt in &rts {
        backdate_runtime_idle(rt, 360);
    }
    let _ = service.reclaim_runtimes(&default_policy).await;
    for host in &hosts {
        host.backdate_empty_since_for_test(Duration::from_secs(360));
    }
    let _ = service.reclaim_runtimes(&default_policy).await;
    assert_eq!(
        service.acp_pool.snapshot_live_hosts().len(),
        0,
        "满 5 分钟后全部宿主应收敛归零至 0"
    );
}

#[tokio::test]
async fn acquire_fifth_host_evicts_empty_host_first_then_quiet_standby_host_and_protects_busy_pinned_recent()
 {
    let (_dir, service, workspace_dir, fake_exe) =
        setup_standby_cap_fake_env("fake-preacquire-agy").await;

    // 1) 建立 4 个不同项目宿主，然后分离第 1 个使其成为 0 会话空宿主，其余 3 个均为安静 60s 的非空热待机宿主。
    let mut hosts = Vec::new();
    let mut tids = Vec::new();
    let mut rts = Vec::new();
    for i in 1..=4usize {
        let proj = workspace_dir.path().join(format!("preacq-proj-{i}"));
        let sid = format!("preacq-{i}");
        let conv = insert_fake_local_project_conversation(&service, &fake_exe, &proj, &sid).await;
        let (rt, _) = service.ensure_runtime(&conv, false).await.unwrap();
        let host = rt.host.clone().unwrap();
        backdate_runtime_idle(&rt, 60);
        tids.push(conv.id);
        hosts.push(host);
        rts.push(rt);
    }
    // 将第 1 个宿主清空为 0 会话空宿主。
    {
        let rt0 = service.runtimes.lock().await.remove(&tids[0]).unwrap();
        service.acp_pool.detach_session_with_token(
            &hosts[0],
            &rt0.native_session_id,
            Some(rt0.attach_token),
            true,
        );
    }
    assert!(hosts[0].is_empty());

    // 场景 A：获取第 5 个不同项目宿主 -> 优先同步关闭 0 会话空宿主 hosts[0]，3 个非空宿主全保留，总数 == 4。
    let proj5 = workspace_dir.path().join("preacq-proj-5");
    let conv5 =
        insert_fake_local_project_conversation(&service, &fake_exe, &proj5, "preacq-5").await;
    let (rt5, _) = service.ensure_runtime(&conv5, false).await.unwrap();
    let host5 = rt5.host.clone().unwrap();
    assert!(
        hosts[0].client.has_exited(),
        "获取第 5 个宿主前必须优先关闭 0 会话空宿主"
    );
    assert!(
        hosts[1].client.is_live() && hosts[2].client.is_live() && hosts[3].client.is_live(),
        "已有 0 会话空宿主释放配额后不得动非空宿主"
    );
    assert_eq!(service.acp_pool.snapshot_live_hosts().len(), 4);

    // 场景 B：当前 4 个非空宿主设为：
    // - hosts[1] (proj-2): busy 执行中
    // - hosts[2] (proj-3): pinned 后台任务
    // - host5    (proj-5): < 30s 刚激活（仅空闲 5s）
    // - hosts[3] (proj-4): 空闲安静 75s（唯一可安全解绑关闭的热待机宿主）
    {
        let mut saved = service.saved.lock().await;
        let c_busy = saved.conversations.get_mut(&tids[1]).unwrap();
        c_busy.active_turn_id = Some("turn-busy-2".into());
        c_busy.turns =
            vec![json!({"id": "turn-busy-2", "status": "inProgress", "items": []})].into();

        let c_pin = saved.conversations.get_mut(&tids[2]).unwrap();
        c_pin.turns = vec![json!({
            "id": "turn-pin-3",
            "status": "completed",
            "items": [{
                "type": "commandExecution",
                "backgroundTaskId": "preacq-3/task-1",
                "backgroundStatus": "unknown"
            }]
        })]
        .into();
    }
    backdate_runtime_idle(&rts[1], 80);
    backdate_runtime_idle(&rts[2], 80);
    backdate_runtime_idle(&rts[3], 75);
    backdate_runtime_idle(&rt5, 5);

    let proj6 = workspace_dir.path().join("preacq-proj-6");
    let conv6 =
        insert_fake_local_project_conversation(&service, &fake_exe, &proj6, "preacq-6").await;
    let (rt6, _) = service.ensure_runtime(&conv6, false).await.unwrap();
    let host6 = rt6.host.clone().unwrap();
    assert!(
        hosts[3].client.has_exited(),
        "无 0 会话空宿主时应精准解绑并关闭唯一满足 >= 30s 且非 busy/非 pinned 的热待机宿主"
    );
    assert!(
        !service.runtimes.lock().await.contains_key(&tids[3]),
        "被整宿主回收的空闲会话应已同步从 runtimes 摘除"
    );
    assert!(
        hosts[1].client.is_live() && hosts[2].client.is_live() && host5.client.is_live(),
        "busy / pinned / < 30s 刚激活宿主必须毫发无损"
    );
    assert_eq!(service.acp_pool.snapshot_live_hosts().len(), 4);

    // 场景 C：此时 4 个宿主全为受保护（hosts[1] busy、hosts[2] pinned、host5 < 30s、host6 < 30s）：
    // 获取第 7 个不同项目宿主必须直接放行（0 次 503），总存活宿主变为 5。
    backdate_runtime_idle(&rt6, 2);
    let proj7 = workspace_dir.path().join("preacq-proj-7");
    let conv7 =
        insert_fake_local_project_conversation(&service, &fake_exe, &proj7, "preacq-7").await;
    let (rt7, _) = service
        .ensure_runtime(&conv7, false)
        .await
        .expect("现有 4 宿主均受保护时获取新项目宿主绝不可返回 503");
    assert!(rt7.host.as_ref().unwrap().client.is_live());
    assert!(host6.client.is_live());
    assert_eq!(service.acp_pool.snapshot_live_hosts().len(), 5);

    service.acp_pool.shutdown_all(Duration::from_secs(2)).await;
}
