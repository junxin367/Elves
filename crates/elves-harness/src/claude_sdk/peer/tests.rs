use super::*;
use tokio::io::duplex;

const NATIVE: &str = "11111111-1111-4111-8111-111111111111";

type Script = Arc<dyn Fn(&Value) -> Vec<Value> + Send + Sync>;

#[derive(Default)]
struct Log {
    cli: StdMutex<Vec<Value>>,
    reader: StdMutex<Vec<Value>>,
    specs: StdMutex<Vec<CliSpec>>,
    /// 假 CLI 收到 host_stop / host_kill 的时刻，以及它真正退出（连接关闭）的时刻。
    stop_seen_at: StdMutex<Option<tokio::time::Instant>>,
    exited_at: StdMutex<Option<tokio::time::Instant>>,
    /// 为真时假读取器在 shared_sync 时不重发快照（真实读取器没有变化时的行为，见 claude_shared.py 的 skip_unchanged）。
    quiet_sync: StdMutex<bool>,
    /// 结束当前假读取器进程（模拟重启 WSL 等外部结束）。
    reader_stop: StdMutex<Option<oneshot::Sender<()>>>,
    /// 为真时假读取器拒绝初始化请求。
    refuse_reader_init: StdMutex<bool>,
    /// 外部主动断开当前假 CLI 进程连接（模拟 CLI 崩溃/意外退出，不走 host_stop）。
    cli_stop: StdMutex<Option<oneshot::Sender<()>>>,
    /// 为真时后续 `spawn_cli` 直接断开连接（模拟权限重启阶段重建新 CLI 失败）。
    refuse_cli_spawn: StdMutex<bool>,
    /// 向当前假读取器注入主动推送帧（用于验证 `shared_delta` 增量合并与失配重同步）。
    reader_push: StdMutex<Option<mpsc::UnboundedSender<Value>>>,
    /// 记录每次 `spawn_reader` 传入的 `(last_offset, last_inode)` 续订水位。
    spawn_reader_cursors: StdMutex<Vec<(u64, u64)>>,
}

impl Log {
    async fn stop_reader(&self) {
        let _ = lock(&self.reader_stop).take().unwrap().send(());
        // 让对端读到结束并完成清理。
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    fn reader_initializations(&self) -> Vec<Value> {
        lock(&self.reader)
            .iter()
            .filter(|request| request["subtype"] == "initialize")
            .cloned()
            .collect()
    }
}

struct Fake {
    log: Arc<Log>,
    cli: Script,
    /// attach_only 时是否存在仍在运行的宿主。
    host_exists: bool,
    /// CLI 一启动通道就关闭（模拟 CLI 无法启动）。
    refuse: bool,
    /// 宿主连接端在发出 host_hello 之前收到的内容会被丢弃（重现真实 WSL 联调中的缺陷）。
    lossy_hello: bool,
    /// 收到 host_stop / host_kill 后 CLI 还要收尾多久才真正退出（带多个 MCP 服务的实例要数秒）。
    stop_delay: Duration,
}

fn line(frame: &Value) -> Vec<u8> {
    let mut bytes = serde_json::to_vec(frame).unwrap();
    bytes.push(b'\n');
    bytes
}

fn success(id: &Value, response: Value) -> Value {
    json!({"type":"control_response","response":{"subtype":"success","request_id":id,"response":response}})
}

fn failure(id: &Value, message: &str) -> Value {
    json!({"type":"control_response","response":{"subtype":"error","request_id":id,"error":message}})
}

fn duplex_io(writer: tokio::io::DuplexStream, reader: tokio::io::DuplexStream) -> Io {
    Io {
        writer: Box::new(writer),
        reader: Box::new(reader),
        stderr: None,
        guard: Box::new(()),
    }
}

async fn write_frames(out: &mut tokio::io::DuplexStream, frames: &[Value]) {
    for frame in frames {
        let _ = out.write_all(&line(frame)).await;
    }
}

/// 收到用户消息后立即回答完并回到空闲（供空闲回收与热编辑测试复用）。
fn finishing_cli(frame: &Value) -> Vec<Value> {
    let mut out = standard_cli(frame);
    if frame["type"] == "user" {
        out.push(json!({"type":"system","subtype":"session_state_changed","state":"idle"}));
    }
    out
}

fn interrupt_script(handler: impl Fn(&Value) -> Vec<Value> + Send + Sync + 'static) -> Script {
    Arc::new(move |frame| {
        if frame["type"] == "control_request" && frame["request"]["subtype"] == "interrupt" {
            return handler(frame);
        }
        standard_cli(frame)
    })
}

/// 贴近真实 CLI 的最小行为：控制请求成功回执；用户消息先回 queued，再进入 running。
fn standard_cli(frame: &Value) -> Vec<Value> {
    match frame["type"].as_str() {
        Some("control_request") => {
            let id = &frame["request_id"];
            let request = &frame["request"];
            match request["subtype"].as_str().unwrap_or("") {
                "initialize" => vec![success(id, json!({"commands":[],"models":[]}))],
                "set_model" => vec![success(id, json!({"model":request["model"]}))],
                "set_permission_mode" if request["mode"] == "bypassPermissions" => {
                    vec![failure(
                        id,
                        "Cannot set permission mode to bypassPermissions",
                    )]
                }
                "set_permission_mode" => vec![success(id, json!({"mode":request["mode"]}))],
                "rewind_conversation" if request["target_message_uuid"] == "refuse" => {
                    vec![success(
                        id,
                        json!({"rewound":false,"reason":"stale_target"}),
                    )]
                }
                "rewind_conversation" => vec![success(id, json!({"rewound":true}))],
                _ => vec![success(id, json!({}))],
            }
        }
        Some("user") => vec![
            json!({"type":"command_lifecycle","command_uuid":frame["uuid"],"state":"queued"}),
            json!({"type":"system","subtype":"session_state_changed","state":"running"}),
        ],
        _ => vec![],
    }
}

#[test]
fn snapshot_spacing_grows_with_frame_size_and_is_capped() {
    // 小会话的间隔不超过合并等待，行为不变。
    assert!(snapshot_spacing(0) <= SNAPSHOT_COALESCE);
    assert!(snapshot_spacing(400_000) <= SNAPSHOT_COALESCE);
    // 实测 19 MB 历史的下游处理约 1 秒，相邻两份快照至少隔开这么久。
    let large = snapshot_spacing(19 * 1024 * 1024);
    assert!(
        large > Duration::from_millis(900) && large < Duration::from_millis(1100),
        "{large:?}"
    );
    assert_eq!(snapshot_spacing(usize::MAX), SNAPSHOT_MAX_SPACING);
    assert!(
        SNAPSHOT_MAX_SPACING <= Duration::from_secs(5),
        "再大也不能让状态更新迟到太久"
    );
}

fn snapshot() -> Value {
    json!({"type":"shared_snapshot","native_id":NATIVE,"job_id":"","native_status":{"tempo":"idle"},
        "messages":[],"history_head":"h","retired_usage":[],"clients":{},"pending":[],"requests":{},
        "preview_basis":null,"updated_at":null,"context_configuration":{},
        "native_control":{"settings":{},"commands":[]}})
}

#[async_trait]
impl Backend for Fake {
    async fn spawn_cli(&self, spec: &CliSpec) -> anyhow::Result<Io> {
        lock(&self.log.specs).push(spec.clone());
        let (writer, mut cli_in) = duplex(1 << 20);
        let (mut cli_out, reader) = duplex(1 << 20);
        if self.refuse || *lock(&self.log.refuse_cli_spawn) {
            drop((cli_in, cli_out));
            return Ok(duplex_io(writer, reader));
        }
        let (script, log) = (self.cli.clone(), self.log.clone());
        let (attach_only, host_exists, lossy, stop_delay) = (
            spec.attach_only,
            self.host_exists,
            self.lossy_hello,
            self.stop_delay,
        );
        tokio::spawn(async move {
            if lossy {
                // 重现真实宿主连接端的缺陷：host_hello 之前收到的内容会被丢掉（曾让 initialize 无人应答）。
                tokio::time::sleep(Duration::from_millis(300)).await;
                let mut scratch = [0u8; 65536];
                let _ = tokio::time::timeout(Duration::from_millis(10), cli_in.read(&mut scratch))
                    .await;
            }
            if attach_only && !host_exists {
                let exit = json!({"type":"host_exit","code":null,"error":"none","stderr":""});
                let _ = cli_out.write_all(&line(&exit)).await;
                return;
            }
            // 真实宿主接上之后总是先发 host_hello，再转交后续帧。
            let hello = json!({"type":"host_hello","pid":1,"state":"idle"});
            let _ = cli_out.write_all(&line(&hello)).await;
            let mut lines = BufReader::new(cli_in).lines();
            // CLI 收尾结束的信号：真实宿主在 CLI 收尾期间保持连接，收尾结束才报告退出并断开。
            let (finished, mut cli_gone) = oneshot::channel::<()>();
            let mut finished = Some(finished);
            let (abort_tx, abort_rx) = oneshot::channel::<()>();
            *lock(&log.cli_stop) = Some(abort_tx);
            let abort_fut = async move {
                if abort_rx.await.is_err() {
                    std::future::pending::<()>().await;
                }
            };
            tokio::pin!(abort_fut);
            loop {
                let next = tokio::select! {
                    next = lines.next_line() => next,
                    _ = &mut cli_gone => break,
                    _ = &mut abort_fut => break,
                };
                // 对端关闭写端：真实的连接端会立刻放开这条连接（即使 CLI 还在收尾），这里同样立刻断开。
                let Ok(Some(text)) = next else {
                    break;
                };
                let frame: Value = serde_json::from_str(&text).unwrap();
                lock(&log.cli).push(frame.clone());
                if frame["type"] == "host_stop" || frame["type"] == "host_kill" {
                    *lock(&log.stop_seen_at) = Some(tokio::time::Instant::now());
                    if let Some(finished) = finished.take() {
                        let log = log.clone();
                        tokio::spawn(async move {
                            tokio::time::sleep(stop_delay).await;
                            *lock(&log.exited_at) = Some(tokio::time::Instant::now());
                            let _ = finished.send(());
                        });
                    }
                    continue;
                }
                write_frames(&mut cli_out, &script(&frame)).await;
            }
        });
        Ok(duplex_io(writer, reader))
    }

    async fn spawn_reader(
        &self,
        _native_id: &str,
        last_offset: u64,
        last_inode: u64,
    ) -> anyhow::Result<ReaderTransport> {
        lock(&self.log.spawn_reader_cursors).push((last_offset, last_inode));
        let (writer, reader_in) = duplex(1 << 20);
        let (mut reader_out, reader) = duplex(1 << 20);
        let log = self.log.clone();
        let (stop, mut stopped) = oneshot::channel();
        *lock(&log.reader_stop) = Some(stop);
        let (push_tx, mut push_rx) = mpsc::unbounded_channel::<Value>();
        *lock(&log.reader_push) = Some(push_tx);
        tokio::spawn(async move {
            let mut lines = BufReader::new(reader_in).lines();
            let mut command = Value::Null;
            loop {
                let next = tokio::select! {
                    next = lines.next_line() => next,
                    pushed = push_rx.recv() => {
                        if let Some(frame) = pushed {
                            write_frames(&mut reader_out, &[frame]).await;
                        }
                        continue;
                    }
                    _ = &mut stopped => break,
                };
                let Ok(Some(text)) = next else {
                    break;
                };
                let frame: Value = serde_json::from_str(&text).unwrap();
                lock(&log.reader).push(frame["request"].clone());
                let (id, request) = (&frame["request_id"], &frame["request"]);
                let mut out = Vec::new();
                match request["subtype"].as_str().unwrap_or("") {
                    "initialize" if *lock(&log.refuse_reader_init) => {
                        out.push(failure(id, "refused"));
                    }
                    "initialize" => {
                        out.push(snapshot());
                        out.push(success(id, json!({"contextConfiguration":{"source":"fake"}})));
                    }
                    "shared_sync" if request["full_snapshot"] == true => {
                        let mut full = snapshot();
                        full["offset"] = json!(512);
                        full["inode"] = json!(777);
                        full["history_head"] = json!("h-resynced");
                        full["messages"] = json!([
                            {"type":"user","uuid":"u-resynced","message":{"content":"resynced"}}
                        ]);
                        out.push(full);
                        out.push(success(id, json!({})));
                    }
                    "shared_sync" => {
                        if !*lock(&log.quiet_sync) {
                            out.push(snapshot());
                        }
                        out.push(success(id, json!({})));
                    }
                    "sdk_prepare" => {
                        let text = request["content"][0]["text"].as_str().unwrap_or("").to_owned();
                        out.push(json!({"type":"shared_delivery_intent","intent":{
                            "id":request["client_id"],"clientUserMessageId":request["client_id"],
                            "_nativeText":text,"_nativeUuid":request["uuid"],"deliveryConfirmed":false}}));
                        out.push(success(id, json!({"text":text})));
                    }
                    "sdk_command" => {
                        command = json!({"id":request["id"],"name":request["name"],"state":"pending"});
                        out.push(json!({"type":"shared_native_command_intent","native_control":{"commands":[command]}}));
                        out.push(success(
                            id,
                            json!({"nativeCommand":{"id":request["id"],"name":request["name"],"state":"pending"}}),
                        ));
                    }
                    "sdk_signal" if request["compacting"] == true && command["name"] == "compact" => {
                        out.push(json!({"type":"shared_compaction_started","native_id":NATIVE,
                            "event":{"id":command["id"],"source":"manual","status":"inProgress","afterUuid":"anchor"}}));
                        // 不提供后续历史快照，验证小帧能独立到达上层。
                        out.push(success(id,json!({})));
                    }
                    "sdk_configured_mode" => out.push(success(id, json!({"mode":"acceptEdits"}))),
                    "sdk_edit_prepare" => out.push(success(
                        id,
                        json!({"content":[{"type":"text","text":request["prompt"]}],"target":request["native_user_id"],
                            "last_seen":"last-1","cwd":"/work"}),
                    )),
                    "sdk_edit_lock_acquire" if request["history_head"] == "occupied" => {
                        out.push(json!({"type":"control_response","response":{
                            "subtype":"error","request_id":id,"code":"ESESSIONOPEN",
                            "error":"原生会话仍在其他 CLI 中打开，未修改历史","not_sent":true
                        }}));
                    }
                    "sdk_edit_lock_acquire" => out.push(success(id, json!({"locked":true}))),
                    "sdk_edit_lock_release" => {
                        out.push(success(id, json!({"released":true})));
                    }
                    "sdk_rewind" if request["target"] == "refuse" => out.push(failure(id, "refused")),
                    "sdk_rewind" => {
                        out.push(success(id, json!({"rewound":true})));
                    }
                    _ => out.push(success(id, json!({}))),
                }
                write_frames(&mut reader_out, &out).await;
            }
        });
        Ok(ReaderTransport::Pipe(duplex_io(writer, reader)))
    }
}

/// 扮演上层：按行收发，收集对端发来的全部帧。
struct Upper {
    writer: Box<dyn AsyncWrite + Send + Unpin>,
    frames: Arc<StdMutex<Vec<Value>>>,
    arrived: Arc<Notify>,
    next: u64,
    log: Arc<Log>,
}

impl Upper {
    fn start(cli: Script, host_exists: bool, idle_stop: Duration) -> Self {
        Self::start_with(cli, host_exists, false, idle_stop)
    }

    fn start_with(cli: Script, host_exists: bool, refuse: bool, idle_stop: Duration) -> Self {
        Self::build(cli, host_exists, refuse, false, idle_stop)
    }

    fn build(
        cli: Script,
        host_exists: bool,
        refuse: bool,
        lossy_hello: bool,
        idle_stop: Duration,
    ) -> Self {
        Self::build_slow(
            cli,
            host_exists,
            refuse,
            lossy_hello,
            Duration::ZERO,
            idle_stop,
        )
    }

    fn build_slow(
        cli: Script,
        host_exists: bool,
        refuse: bool,
        lossy_hello: bool,
        stop_delay: Duration,
        idle_stop: Duration,
    ) -> Self {
        let log = Arc::new(Log::default());
        let backend = Arc::new(Fake {
            log: log.clone(),
            cli,
            host_exists,
            refuse,
            lossy_hello,
            stop_delay,
        });
        let (writer, reader) = super::super::connect_with(backend, NATIVE, false, idle_stop);
        let frames = Arc::new(StdMutex::new(Vec::new()));
        let arrived = Arc::new(Notify::new());
        let (collected, wake) = (frames.clone(), arrived.clone());
        tokio::spawn(async move {
            let mut lines = BufReader::new(reader).lines();
            while let Ok(Some(text)) = lines.next_line().await {
                lock(&collected).push(serde_json::from_str(&text).unwrap());
                wake.notify_waiters();
            }
        });
        Self {
            writer: Box::new(writer),
            frames,
            arrived,
            next: 0,
            log,
        }
    }

    fn standard() -> Self {
        Self::start(Arc::new(standard_cli), false, Duration::from_secs(600))
    }

    /// 发控制请求并返回 `response` 对象；回执之前到达的帧都在 `frames` 里，可检查先后顺序。
    async fn call(&mut self, request: Value) -> Value {
        self.next += 1;
        let id = format!("req-{}", self.next);
        self.writer
            .write_all(&line(
                &json!({"type":"control_request","request_id":id,"request":request}),
            ))
            .await
            .unwrap();
        let frames = self.frames.clone();
        let arrived = self.arrived.clone();
        tokio::time::timeout(Duration::from_secs(120), async move {
            loop {
                let notified = arrived.notified();
                if let Some(found) = lock(&frames).iter().find(|frame| {
                    frame["type"] == "control_response" && frame["response"]["request_id"] == id
                }) {
                    return found["response"].clone();
                }
                notified.await;
            }
        })
        .await
        .expect("对端应该答复控制请求")
    }

    async fn wait_for(&self, predicate: impl Fn(&Value) -> bool) -> Value {
        let (frames, arrived) = (self.frames.clone(), self.arrived.clone());
        tokio::time::timeout(Duration::from_secs(120), async move {
            loop {
                let notified = arrived.notified();
                if let Some(found) = lock(&frames).iter().find(|frame| predicate(frame)) {
                    return found.clone();
                }
                notified.await;
            }
        })
        .await
        .expect("应该收到对端的帧")
    }

    fn frames(&self) -> Vec<Value> {
        lock(&self.frames).clone()
    }

    fn cli_log(&self) -> Vec<Value> {
        lock(&self.log.cli).clone()
    }

    fn reader_log(&self) -> Vec<Value> {
        lock(&self.log.reader).clone()
    }

    fn reader_subtypes(&self) -> Vec<String> {
        self.reader_log()
            .iter()
            .map(|r| r["subtype"].as_str().unwrap().to_owned())
            .collect()
    }

    fn cli_user_count(&self) -> usize {
        self.cli_log()
            .iter()
            .filter(|frame| frame["type"] == "user")
            .count()
    }

    fn cli_has_type(&self, kind: &str) -> bool {
        self.cli_log().iter().any(|frame| frame["type"] == kind)
    }

    async fn send_ok(&mut self, client: &str, text: &str) -> Value {
        let response = self.call(send_request(client, text)).await;
        assert_eq!(response["subtype"], "success", "{response}");
        response
    }

    async fn wait_idle(&self) -> Value {
        self.wait_for(|f| f["type"] == "shared_snapshot" && f["native_status"]["tempo"] == "idle")
            .await
    }

    async fn start_initialized_idle(cli: Script) -> Self {
        let mut upper = Self::start(cli, false, Duration::from_secs(600));
        upper.initialize(json!({})).await;
        upper.send_ok("client-1", "first").await;
        upper.wait_idle().await;
        upper
    }

    async fn start_working(cli: Script) -> Self {
        let mut upper = Self::start(cli, false, Duration::from_secs(600));
        upper.initialize(json!({})).await;
        upper.send_ok("client-1", "work").await;
        upper
    }

    fn last_frame_index(&self, frame_type: &str) -> Option<usize> {
        self.frames().iter().rposition(|f| f["type"] == frame_type)
    }

    fn assert_resumed_respawn(&self, expected_specs: usize) {
        let specs = lock(&self.log.specs).clone();
        assert_eq!(specs.len(), expected_specs);
        assert!(specs[expected_specs - 1].resumed);
    }

    async fn initialize(&mut self, extra: Value) -> Value {
        let mut request = json!({"subtype":"initialize","catalog":{"models":[],"commands":[],
            "permissionModes":["default","acceptEdits","plan","auto","bypassPermissions"]},
            "model":"","effort":"","permission_mode":"configured","attach":false,
            "clients":{},"pending":[],"native_control":{}});
        for (key, value) in extra.as_object().into_iter().flatten() {
            request[key] = value.clone();
        }
        self.call(request).await
    }

    fn position(&self, predicate: impl Fn(&Value) -> bool) -> Option<usize> {
        self.frames().iter().position(predicate)
    }
}

fn send_request(client: &str, text: &str) -> Value {
    json!({"subtype":"shared_send","client_id":client,"steer":false,"idle_only":false,
        "content":[{"type":"text","text":text}]})
}

/// 真实 WSL 联调中发现：宿主连接端会丢掉 host_hello 之前收到的内容，initialize 无人应答，白等 60 秒。
/// 对端必须先等到 host_hello 再写第一条请求。
#[tokio::test(start_paused = true)]
async fn nothing_is_written_to_the_host_before_its_hello() {
    let mut upper = Upper::build(
        Arc::new(standard_cli),
        false,
        false,
        true,
        Duration::from_secs(600),
    );
    upper.initialize(json!({})).await;
    let response = upper.call(send_request("client-1", "你好")).await;
    assert_eq!(response["subtype"], "success", "{response}");
    assert_eq!(
        upper.cli_log()[0]["request"]["subtype"],
        "initialize",
        "hello 之后才握手，没有丢帧"
    );
}

#[tokio::test(start_paused = true)]
async fn initialize_starts_the_reader_but_not_the_cli() {
    let mut upper = Upper::standard();
    let response = upper.initialize(json!({})).await;
    assert_eq!(response["subtype"], "success");
    assert_eq!(
        response["response"]["contextConfiguration"]["source"],
        "fake"
    );
    assert_eq!(upper.reader_log()[0]["subtype"], "initialize");
    assert!(upper.cli_log().is_empty(), "只读历史不启动 CLI");
    assert!(lock(&upper.log.specs).is_empty());
}

#[tokio::test(start_paused = true)]
async fn background_task_control_checks_run_before_writing_and_keeps_other_task_alive() {
    let mut upper = Upper::start(
        Arc::new(|frame| {
            if frame["type"] == "user" {
                let mut out = standard_cli(frame);
                out.push(json!({"type":"system","subtype":"init","claude_code_version":"2.1.330"}));
                for task in ["A", "B"] {
                    out.push(
                        json!({"type":"system","subtype":"task_started","task_id":task,
                "run_id":format!("run-{task}"),"is_backgrounded":true,"task_type":"local_bash"}),
                    );
                }
                return out;
            }
            let req = &frame["request"];
            match req["subtype"].as_str() {
                Some("get_task_output") => vec![success(
                    &frame["request_id"],
                    json!({"output":
                if req["task_id"]=="A" {" \r\nA [killed]\n"} else {" \r\nB\n"},"truncated":false}),
                )],
                Some("stop_task") => vec![
                    success(&frame["request_id"], json!({})),
                    json!({"type":"system",
                "subtype":"task_notification","task_id":req["task_id"],"run_id":"run-A","status":"stopped"}),
                ],
                _ => standard_cli(frame),
            }
        }),
        false,
        Duration::from_secs(600),
    );
    upper.initialize(json!({})).await;
    let call = |sub: &str, id: &str, run: &str| json!({"subtype":sub,"task_id":id,"run_id":run});
    assert_eq!(
        upper.call(call("stop_task", "A", "run-A")).await["subtype"],
        "error"
    );
    upper.call(send_request("client-1", "fixture")).await;
    upper
        .wait_for(|f| {
            f["native_status"]["backgroundTaskItems"]
                .as_array()
                .is_some_and(|rs| rs.len() == 2)
        })
        .await;
    assert_eq!(
        upper.call(call("stop_task", "B", "run-A")).await["subtype"],
        "error"
    );
    assert_eq!(
        upper.call(call("stop_task", "A", "run-A")).await["subtype"],
        "success"
    );
    let output = upper.call(call("get_task_output", "B", "run-B")).await;
    assert_eq!(output["response"]["output"], " \r\nB\n");
    upper
        .wait_for(|f| {
            f["background_task_results"].as_array().is_some_and(|rs| {
                rs.iter()
                    .any(|r| r["taskId"] == "A" && r["output"] == " \r\nA [killed]\n")
            })
        })
        .await;
    let sent = upper.cli_log();
    assert_eq!(
        sent.iter()
            .filter(|f| f["request"]["subtype"] == "stop_task")
            .count(),
        1
    );
    assert!(!sent.iter().any(|f| f["request"]["subtype"] == "interrupt"));
}

#[tokio::test(start_paused = true)]
async fn send_starts_the_cli_and_confirms_only_after_the_queued_receipt() {
    let mut upper = Upper::standard();
    upper.initialize(json!({})).await;
    let response = upper.call(send_request("client-1", "你好")).await;
    assert_eq!(response["subtype"], "success", "{response}");
    assert_eq!(response["response"]["accepted"], true);

    let cli = upper.cli_log();
    assert_eq!(
        cli[0]["request"]["subtype"], "initialize",
        "新启动的 CLI 先握手"
    );
    let user = cli
        .iter()
        .find(|frame| frame["type"] == "user")
        .expect("消息应写入 CLI");
    assert_eq!(user["message"]["content"][0]["text"], "你好");
    assert!(user.get("priority").is_none(), "普通消息不带 priority");
    let uuid = user["uuid"].as_str().unwrap();

    let reader = upper.reader_subtypes();
    assert_eq!(
        &reader[reader.len() - 2..],
        ["sdk_prepare", "sdk_delivered"]
    );
    let intent = upper
        .position(|f| f["type"] == "shared_delivery_intent")
        .expect("派发意图应转交上层");
    let answer = upper
        .position(|f| f["type"] == "control_response" && f["response"]["request_id"] == "req-2")
        .unwrap();
    assert!(intent < answer, "意图必须先于回执到达上层");
    assert_eq!(upper.frames()[intent]["intent"]["_nativeUuid"], uuid);
}

#[tokio::test(start_paused = true)]
async fn steer_messages_ask_the_cli_for_next_priority() {
    let mut upper = Upper::standard();
    upper.initialize(json!({})).await;
    let mut request = send_request("client-1", "改一下方向");
    request["steer"] = json!(true);
    assert_eq!(upper.call(request).await["subtype"], "success");
    let cli = upper.cli_log();
    let user = cli.iter().find(|frame| frame["type"] == "user").unwrap();
    assert_eq!(user["priority"], "next");
}

/// CLI 只解析最后一段文字：引用必须单独成段，提问和图片路径留在最后一段；用换行拼起来要和登记的原文一字不差。
#[tokio::test(start_paused = true)]
async fn quotes_reach_the_cli_in_their_own_block_before_the_prompt() {
    let quotes = "> [AI] 看 @docs/a.md";
    let question = "\n什么意思\n@/uploads/0.png";
    let text = format!("{quotes}\n{question}");
    let mut upper = Upper::start_initialized_idle(Arc::new(finishing_cli)).await;
    for (mut request, start, expected) in [
        (
            send_request("quote-1", &text),
            json!(quotes.len() + 2),
            json!([{"type":"text","text":quotes},{"type":"text","text":question}]),
        ),
        (
            edit_request(&text),
            json!(quotes.len() + 2),
            json!([{"type":"text","text":quotes},{"type":"text","text":question}]),
        ),
        // 位置对不上时宁可不分段，也不能切坏正文。
        (
            send_request("quote-2", &text),
            json!(quotes.len() - 1),
            json!([{"type":"text","text":text}]),
        ),
    ] {
        request["prompt_start"] = start;
        let response = upper.call(request).await;
        assert_eq!(response["subtype"], "success", "{response}");
        let cli = upper.cli_log();
        let sent = cli.iter().rfind(|frame| frame["type"] == "user").unwrap();
        assert_eq!(sent["message"]["content"], expected);
    }
}

#[tokio::test(start_paused = true)]
async fn missing_receipt_is_reported_as_unknown_and_never_resent() {
    // 假 CLI 收到消息后不回 queued：对端只能报告“结果待核对”，不能自动重发。
    let silent: Script = Arc::new(|frame| {
        if frame["type"] == "user" {
            vec![]
        } else {
            standard_cli(frame)
        }
    });
    let mut upper = Upper::start(silent, false, Duration::from_secs(600));
    upper.initialize(json!({})).await;
    let response = upper.call(send_request("client-1", "hi")).await;
    assert_eq!(response["subtype"], "error");
    assert_eq!(
        response["not_sent"], false,
        "已写入但未确认，不能当作未发送"
    );
    assert_eq!(upper.cli_user_count(), 1);
    let reader = upper.reader_subtypes();
    assert!(
        !reader.contains(&"sdk_abandon".to_owned()),
        "未确认的意图必须保留供核对"
    );
    assert!(!reader.contains(&"sdk_delivered".to_owned()));
}

#[tokio::test(start_paused = true)]
async fn failing_to_reach_the_cli_reports_not_sent_and_registers_no_intent() {
    let mut upper = Upper::start_with(
        Arc::new(standard_cli),
        false,
        true,
        Duration::from_secs(600),
    );
    upper.initialize(json!({})).await;
    let response = upper.call(send_request("client-1", "hi")).await;
    assert_eq!(response["subtype"], "error", "{response}");
    assert_eq!(response["not_sent"], true, "CLI 没有连上，消息一定没有发出");
    let reader = upper.reader_subtypes();
    assert!(
        !reader.contains(&"sdk_prepare".to_owned()),
        "没连上 CLI 就不登记派发意图"
    );
}

#[tokio::test(start_paused = true)]
async fn warming_starts_the_cli_without_sending_and_a_later_send_reuses_it() {
    let mut upper = Upper::standard();
    upper.initialize(json!({})).await;
    assert!(lock(&upper.log.specs).is_empty(), "初始化不启动 CLI");
    let reply = upper.call(json!({"subtype":"shared_warm"})).await;
    assert_eq!(reply["subtype"], "success", "{reply}");
    assert_eq!(reply["response"]["warm"], true);
    assert_eq!(lock(&upper.log.specs).len(), 1, "预热启动了一个 CLI");
    assert!(
        !upper.cli_log().iter().any(|frame| frame["type"] == "user"),
        "预热不能向 CLI 写任何用户消息"
    );
    assert_eq!(
        upper.call(send_request("client-1", "hi")).await["subtype"],
        "success"
    );
    assert_eq!(
        lock(&upper.log.specs).len(),
        1,
        "发送复用预热好的 CLI，不再启动第二个"
    );
    // 已经运行的 CLI 再预热：没有新启动，也不算预热。
    let again = upper.call(json!({"subtype":"shared_warm"})).await;
    assert_eq!(again["response"]["warm"], false);
    assert_eq!(lock(&upper.log.specs).len(), 1);
}

#[tokio::test(start_paused = true)]
async fn a_warmed_cli_that_is_never_used_is_reclaimed_early() {
    let mut upper = Upper::standard();
    upper.initialize(json!({})).await;
    upper.call(json!({"subtype":"shared_warm"})).await;
    tokio::time::sleep(WARM_IDLE_STOP - Duration::from_secs(40)).await;
    assert!(lock(&upper.log.stop_seen_at).is_none(), "预热期限内不回收");
    tokio::time::sleep(Duration::from_secs(120)).await;
    assert!(
        lock(&upper.log.stop_seen_at).is_some(),
        "预热后一直没有发送消息，2 分钟左右就收回，不占用 10 分钟"
    );
}

#[tokio::test(start_paused = true)]
async fn sending_after_warming_restores_the_normal_idle_time() {
    let mut upper = Upper::start(Arc::new(finishing_cli), false, Duration::from_secs(600));
    upper.initialize(json!({})).await;
    upper.call(json!({"subtype":"shared_warm"})).await;
    upper.send_ok("client-1", "hi").await;
    tokio::time::sleep(Duration::from_secs(300)).await;
    assert!(
        lock(&upper.log.stop_seen_at).is_none(),
        "发送过消息的 CLI 按正常的 10 分钟回收，不能被预热的短期限收走"
    );
    tokio::time::sleep(Duration::from_secs(400)).await;
    assert!(lock(&upper.log.stop_seen_at).is_some());
}

#[tokio::test(start_paused = true)]
async fn warming_a_running_cli_does_not_shorten_its_idle_time() {
    let mut upper = Upper::start(Arc::new(finishing_cli), false, Duration::from_secs(600));
    upper.initialize(json!({})).await;
    upper.call(send_request("client-1", "hi")).await;
    upper.call(json!({"subtype":"shared_warm"})).await;
    tokio::time::sleep(Duration::from_secs(300)).await;
    assert!(lock(&upper.log.stop_seen_at).is_none());
    tokio::time::sleep(Duration::from_secs(400)).await;
    assert!(
        lock(&upper.log.stop_seen_at).is_some(),
        "已经在运行的 CLI 仍按原来的 10 分钟回收"
    );
}

#[tokio::test(start_paused = true)]
async fn warming_reports_a_cli_that_cannot_start() {
    let mut upper = Upper::start_with(
        Arc::new(standard_cli),
        false,
        true,
        Duration::from_secs(600),
    );
    upper.initialize(json!({})).await;
    let reply = upper.call(json!({"subtype":"shared_warm"})).await;
    assert_eq!(reply["subtype"], "error", "{reply}");
    assert_eq!(reply["not_sent"], true);
}

#[tokio::test(start_paused = true)]
async fn idle_only_sends_wait_while_the_cli_is_busy() {
    let mut upper = Upper::standard();
    upper.initialize(json!({})).await;
    upper.send_ok("client-1", "first").await;
    let mut next = send_request("client-2", "second");
    next["idle_only"] = json!(true);
    let response = upper.call(next).await;
    assert_eq!(response["response"]["deferred"], true);
    assert_eq!(upper.cli_user_count(), 1);
}

/// 收到包含 RUN 的消息后，假 CLI 进入执行并请求一次工具审批。
fn approval_cli(frame: &Value) -> Vec<Value> {
    let mut out = standard_cli(frame);
    if frame["type"] == "user" && frame["message"]["content"][0]["text"] == "RUN" {
        out.push(
            json!({"type":"control_request","request_id":"tool-1","request":{
            "subtype":"can_use_tool","tool_name":"Bash","input":{"command":"touch a"},
            "tool_use_id":"toolu_1","description":"create a file"}}),
        );
        out.push(
            json!({"type":"system","subtype":"session_state_changed","state":"requires_action"}),
        );
    }
    out
}

#[tokio::test(start_paused = true)]
async fn approvals_are_listed_in_the_snapshot_and_answers_reach_the_cli() {
    let mut upper = Upper::start(Arc::new(approval_cli), false, Duration::from_secs(600));
    upper.initialize(json!({})).await;
    assert_eq!(
        upper.call(send_request("client-1", "RUN")).await["subtype"],
        "success"
    );
    let waiting = upper
        .wait_for(|frame| {
            frame["type"] == "shared_snapshot"
                && frame["native_status"]["sessionStatus"] == "waiting"
        })
        .await;
    assert_eq!(waiting["native_status"]["needs"], "permission prompt");
    assert_eq!(waiting["requests"]["tool-1"]["tool_name"], "Bash");

    let answer = json!({"subtype":"shared_answer","response":{"subtype":"success","request_id":"tool-1",
        "response":{"behavior":"allow","updatedInput":{"command":"touch a"}}}});
    assert_eq!(upper.call(answer.clone()).await["subtype"], "success");
    let reply = upper
        .cli_log()
        .into_iter()
        .find(|frame| {
            frame["type"] == "control_response" && frame["response"]["request_id"] == "tool-1"
        })
        .expect("审批回复应写给 CLI");
    assert_eq!(reply["response"]["response"]["behavior"], "allow");
    assert_eq!(reply["response"]["response"]["toolUseID"], "toolu_1");

    // 同一请求不能回答第二次。
    let again = upper.call(answer).await;
    assert_eq!(again["subtype"], "error");
    assert_eq!(again["code"], "ESTALE");
}

#[tokio::test(start_paused = true)]
async fn shared_sync_publishes_the_snapshot_before_its_receipt() {
    let mut upper = Upper::standard();
    upper.initialize(json!({})).await;
    let before = upper.frames().len();
    assert_eq!(
        upper.call(json!({"subtype":"shared_sync"})).await["subtype"],
        "success"
    );
    let receipt = upper.last_frame_index("control_response").unwrap();
    let frames = upper.frames();
    let snapshot = frames[before..receipt]
        .iter()
        .rposition(|f| f["type"] == "shared_snapshot");
    assert!(snapshot.is_some(), "上层必须先看到最新快照再收到回执");
    assert_eq!(
        frames[before + snapshot.unwrap()]["native_status"]["sessionAlive"],
        false
    );
}

#[tokio::test(start_paused = true)]
async fn shared_sync_does_not_resend_an_unchanged_snapshot_but_still_publishes_changes() {
    // 用户要求缩短发送前的等待：没有变化时上层手里的快照就是最新的，不再为它复制、序列化并重发整份历史。
    let mut upper = Upper::standard();
    upper.initialize(json!({})).await;
    upper.wait_for(|f| f["type"] == "shared_snapshot").await;
    let snapshots = |upper: &Upper| {
        upper
            .frames()
            .iter()
            .filter(|f| f["type"] == "shared_snapshot")
            .count()
    };
    *lock(&upper.log.quiet_sync) = true;
    let settled = snapshots(&upper);
    assert_eq!(
        upper.call(json!({"subtype":"shared_sync"})).await["subtype"],
        "success"
    );
    assert_eq!(snapshots(&upper), settled, "读取器和实时状态都没变，不重发");

    // 读取器有了新内容（假读取器重发一份快照）：回执之前上层必须已经看到。
    *lock(&upper.log.quiet_sync) = false;
    assert_eq!(
        upper.call(json!({"subtype":"shared_sync"})).await["subtype"],
        "success"
    );
    let receipt = upper.last_frame_index("control_response").unwrap();
    let latest = upper.last_frame_index("shared_snapshot").unwrap();
    assert!(snapshots(&upper) > settled, "有变化时发出新的快照");
    assert!(latest < receipt, "回执之前上层必须已经看到最新快照");
}

#[tokio::test(start_paused = true)]
async fn an_exited_reader_is_restarted_with_the_latest_state_before_it_is_used_again() {
    // 重启过 WSL 之后读取器进程不在了：下一次发送前的同步要重新启动它，而不是让这条连接从此无法发送。
    let mut upper = Upper::standard();
    upper.initialize(json!({"clients":{"stale":"value"}})).await;
    upper.call(json!({"subtype":"shared_sync"})).await;
    let sent = upper.call(send_request("client-1", "第一条")).await;
    assert_eq!(sent["subtype"], "success");
    assert_eq!(
        upper.log.reader_initializations().len(),
        1,
        "读取器正常时不重启"
    );

    upper.log.stop_reader().await;
    let response = upper.call(json!({"subtype":"shared_sync"})).await;
    assert_eq!(response["subtype"], "success", "{response}");
    let initializations = upper.log.reader_initializations();
    assert_eq!(initializations.len(), 2);
    // 按读取器最后报告的状态恢复，不退回建立连接时的旧值；快照之后的派发意图也不丢。
    assert_eq!(initializations[1]["clients"], json!({}));
    assert_eq!(
        initializations[1]["native_control"],
        snapshot()["native_control"]
    );
    assert_eq!(
        initializations[1]["pending"][0]["clientUserMessageId"],
        "client-1"
    );
}

#[tokio::test(start_paused = true)]
async fn typing_warms_the_session_and_also_restarts_an_exited_reader() {
    let mut upper = Upper::standard();
    upper.initialize(json!({})).await;
    upper.log.stop_reader().await;
    let response = upper.call(json!({"subtype":"shared_warm"})).await;
    assert_eq!(response["subtype"], "success", "{response}");
    assert_eq!(upper.log.reader_initializations().len(), 2);
}

#[tokio::test(start_paused = true)]
async fn a_reader_that_cannot_restart_reports_why_and_is_retried_on_the_next_request() {
    let mut upper = Upper::standard();
    upper.initialize(json!({})).await;
    upper.log.stop_reader().await;
    *lock(&upper.log.refuse_reader_init) = true;
    let response = upper.call(json!({"subtype":"shared_sync"})).await;
    assert_eq!(response["subtype"], "error");
    assert!(
        response["error"]
            .as_str()
            .unwrap()
            .starts_with("Claude 历史读取器初始化失败"),
        "{response}"
    );
    // 初始化失败的读取器不能当作可用：下一次请求重新启动，而不是向它同步后答成功。
    *lock(&upper.log.refuse_reader_init) = false;
    let response = upper.call(json!({"subtype":"shared_sync"})).await;
    assert_eq!(response["subtype"], "success", "{response}");
    assert_eq!(upper.log.reader_initializations().len(), 3);
}

#[tokio::test(start_paused = true)]
async fn model_and_effort_chosen_before_the_cli_starts_are_applied_after_it_starts() {
    let mut upper = Upper::standard();
    upper
        .initialize(json!({"model":"opus","effort":"high"}))
        .await;
    let response = upper
        .call(json!({"subtype":"set_model","model":"sonnet"}))
        .await;
    assert_eq!(
        response["response"]["nativeSettings"]["model"], "sonnet",
        "未启动时只更新展示"
    );
    assert!(upper.cli_log().is_empty());
    assert_eq!(
        upper.call(send_request("client-1", "hi")).await["subtype"],
        "success"
    );
    let subtypes: Vec<_> = upper
        .cli_log()
        .iter()
        .filter(|frame| frame["type"] == "control_request")
        .map(|frame| frame["request"]["subtype"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(subtypes, ["initialize", "set_model", "apply_flag_settings"]);
    let model = upper
        .cli_log()
        .into_iter()
        .find(|f| f["request"]["subtype"] == "set_model")
        .unwrap();
    assert_eq!(
        model["request"]["model"], "sonnet",
        "CLI 启动后恢复网页里最新选择的模型"
    );
}

async fn start_busy_peer_with_idle_on_interrupt() -> Upper {
    let idle_after_run: Script = Arc::new(|frame| {
        let mut out = standard_cli(frame);
        if frame["type"] == "control_request" && frame["request"]["subtype"] == "interrupt" {
            out.push(json!({"type":"system","subtype":"session_state_changed","state":"idle"}));
        }
        out
    });
    let mut upper = Upper::start(idle_after_run, false, Duration::from_secs(600));
    upper.initialize(json!({})).await;
    assert_eq!(
        upper.call(send_request("client-1", "work")).await["subtype"],
        "success"
    );
    upper
}

async fn request_pending_bypass_permission(upper: &mut Upper) {
    let response = upper
        .call(json!({"subtype":"set_permission_mode","mode":"bypassPermissions"}))
        .await;
    assert_eq!(response["response"]["permissionPending"], true);
    assert_eq!(
        response["response"]["nativeSettings"]["changes"]["permissionMode"]["state"],
        "pending"
    );
}

#[tokio::test(start_paused = true)]
async fn bypass_permission_is_pending_while_busy_and_restarts_the_cli_when_idle() {
    let mut upper = start_busy_peer_with_idle_on_interrupt().await;
    // 会话正在执行：完全访问只登记，不重启。
    request_pending_bypass_permission(&mut upper).await;
    assert_eq!(
        lock(&upper.log.specs).len(),
        1,
        "执行中不能为了切换权限重启 CLI"
    );

    // 执行结束后重启，并在新进程的启动参数里带上完全访问。
    upper.call(json!({"subtype":"interrupt"})).await;
    let applied = upper
        .wait_for(|frame| {
            frame["type"] == "shared_snapshot"
                && frame["native_control"]["settings"]["changes"]["permissionMode"]["state"]
                    == "applied"
        })
        .await;
    assert_eq!(
        applied["native_control"]["settings"]["permissionMode"],
        "bypassPermissions"
    );
    let specs = lock(&upper.log.specs).clone();
    assert_eq!(specs.len(), 2);
    assert_eq!(
        specs[1].permission_mode.as_deref(),
        Some("bypassPermissions")
    );
    assert!(specs[1].resumed, "重启后必须用 --resume 接上同一个原生会话");
    assert!(
        upper
            .cli_log()
            .iter()
            .any(|frame| frame["type"] == "host_stop")
    );
}

#[tokio::test(start_paused = true)]
async fn manual_and_configured_permission_modes_are_translated_for_the_cli() {
    let mut upper = Upper::standard();
    upper.initialize(json!({})).await;
    // 未启动：记入下次启动参数。
    let response = upper
        .call(json!({"subtype":"set_permission_mode","mode":"manual"}))
        .await;
    assert_eq!(
        response["response"]["nativeSettings"]["permissionMode"],
        "default"
    );
    let response = upper
        .call(json!({"subtype":"set_permission_mode","mode":"configured"}))
        .await;
    assert_eq!(
        response["response"]["nativeSettings"]["permissionMode"], "acceptEdits",
        "沿用实例配置的模式"
    );
    assert_eq!(
        upper.call(send_request("client-1", "hi")).await["subtype"],
        "success"
    );
    assert_eq!(
        lock(&upper.log.specs)[0].permission_mode.as_deref(),
        Some("acceptEdits")
    );
}

#[tokio::test(start_paused = true)]
async fn attaching_without_a_host_keeps_the_session_idle_and_does_not_start_a_cli() {
    let mut upper = Upper::start(Arc::new(standard_cli), false, Duration::from_secs(600));
    let response = upper.initialize(json!({"attach":true})).await;
    assert_eq!(response["subtype"], "success", "没有宿主不是错误");
    let spec = lock(&upper.log.specs)[0].clone();
    assert!(spec.attach_only, "恢复连接只接入已有宿主");
    let sync = upper.call(json!({"subtype":"shared_sync"})).await;
    assert_eq!(sync["subtype"], "success");
    let latest = upper
        .frames()
        .into_iter()
        .rev()
        .find(|f| f["type"] == "shared_snapshot")
        .unwrap();
    assert_eq!(latest["native_status"]["sessionAlive"], false);
}

#[tokio::test(start_paused = true)]
async fn attaching_to_a_running_host_resumes_the_live_state() {
    let replaying: Script = Arc::new(|frame| {
        let mut out = standard_cli(frame);
        if frame["type"] == "control_request" && frame["request"]["subtype"] == "initialize" {
            out.push(json!({"type":"system","subtype":"session_state_changed","state":"running"}));
        }
        out
    });
    let mut upper = Upper::start(replaying, true, Duration::from_secs(600));
    upper.initialize(json!({"attach":true})).await;
    let running = upper
        .wait_for(|f| {
            f["type"] == "shared_snapshot" && f["native_status"]["sessionStatus"] == "busy"
        })
        .await;
    assert_eq!(running["native_status"]["sessionAlive"], true);
    assert_eq!(running["native_status"]["tempo"], "active");
}

#[tokio::test(start_paused = true)]
async fn an_idle_cli_is_stopped_after_the_idle_period_and_restarted_with_resume() {
    // 假 CLI 立刻跑完这一轮：消息被接收、执行、回到空闲。
    let mut upper = Upper::start(Arc::new(finishing_cli), false, Duration::from_secs(60));
    upper.initialize(json!({})).await;
    upper.send_ok("client-1", "hi").await;
    assert_eq!(lock(&upper.log.specs).len(), 1);
    tokio::time::sleep(Duration::from_secs(120)).await;
    assert!(upper.cli_has_type("host_stop"), "空闲超时后请求宿主收尾");
    // 下一条消息重新启动 CLI，并用 --resume 接上同一个原生会话。
    upper.send_ok("client-2", "again").await;
    upper.assert_resumed_respawn(2);
}

#[tokio::test(start_paused = true)]
async fn shutdown_refuses_while_active_and_stops_the_cli_when_idle() {
    let mut upper = Upper::standard();
    upper.initialize(json!({})).await;
    let idle = upper.call(json!({"subtype":"shared_shutdown"})).await;
    assert_eq!(idle["response"]["stopped"], true, "没有 CLI 时视为已停止");
    assert_eq!(
        upper.call(send_request("client-1", "hi")).await["subtype"],
        "success"
    );
    let busy = upper.call(json!({"subtype":"shared_shutdown"})).await;
    assert_eq!(busy["response"]["stopped"], false);
    assert_eq!(busy["response"]["reason"], "active");
}

#[tokio::test(start_paused = true)]
async fn native_commands_are_registered_then_written_as_slash_text() {
    let mut upper = Upper::start(
        Arc::new(|frame| {
            let mut frames = standard_cli(frame);
            if frame["type"] == "user" {
                frames.push(json!({"type":"system","subtype":"status","status":"compacting"}));
            }
            frames
        }),
        false,
        Duration::from_secs(60),
    );
    upper.initialize(json!({})).await;
    let response = upper
        .call(json!({"subtype":"shared_native_command","id":"cmd-1","name":"compact","argument":"focus","expectedGoal":null}))
        .await;
    assert_eq!(response["subtype"], "success", "{response}");
    assert_eq!(response["response"]["accepted"], true);
    assert_eq!(response["response"]["nativeCommand"]["id"], "cmd-1");
    let user = upper
        .cli_log()
        .into_iter()
        .find(|frame| frame["type"] == "user")
        .unwrap();
    assert_eq!(user["message"]["content"][0]["text"], "/compact focus");
    let registered = upper
        .position(|f| f["type"] == "shared_native_command_intent")
        .unwrap();
    let receipt = upper
        .position(|f| f["type"] == "control_response" && f["response"]["request_id"] == "req-2")
        .unwrap();
    assert!(registered < receipt);
    let started = upper
        .wait_for(|f| f["type"] == "shared_compaction_started")
        .await;
    assert_eq!(started["event"]["id"], "cmd-1");
    assert!(started.get("messages").is_none());
}

fn edit_request(prompt: &str) -> Value {
    json!({"subtype":"shared_edit_message","client_id":"edit-1","native_user_id":"u-1",
        "history_head":"h","prompt":prompt,"model":"sonnet","effort":"high"})
}

#[tokio::test(start_paused = true)]
async fn editing_rewinds_live_cli_in_place_without_stopping_or_respawning() {
    let mut upper = Upper::start_initialized_idle(Arc::new(finishing_cli)).await;

    let response = upper.call(edit_request("改后的内容")).await;
    assert_eq!(response["subtype"], "success", "{response}");
    assert_eq!(response["response"]["reverted"], true);
    let cli = upper.cli_log();
    assert!(
        !upper.cli_has_type("host_stop"),
        "热会话原地回退不应停止存活 CLI"
    );
    let rewind_pos = cli
        .iter()
        .position(|f| f["request"]["subtype"] == "rewind_conversation")
        .expect("存活 CLI 应直接收到 rewind_conversation");
    let resend = cli.iter().rposition(|f| f["type"] == "user").unwrap();
    assert!(rewind_pos < resend);
    assert_eq!(cli[resend]["message"]["content"][0]["text"], "改后的内容");
    let reader = upper.reader_subtypes();
    let prepare = reader.iter().position(|r| r == "sdk_edit_prepare").unwrap();
    let acquire = reader
        .iter()
        .position(|r| r == "sdk_edit_lock_acquire")
        .unwrap();
    let release = reader
        .iter()
        .position(|r| r == "sdk_edit_lock_release")
        .unwrap();
    assert!(prepare < acquire && acquire < release);
    // 核对锁请求带上了宿主回报的受控 CLI PID（pid: 1）以豁免自身。
    let acquire_req = upper
        .reader_log()
        .into_iter()
        .find(|r| r["subtype"] == "sdk_edit_lock_acquire")
        .unwrap();
    assert_eq!(acquire_req["allowed_pid"], 1);
    let specs = lock(&upper.log.specs).clone();
    assert_eq!(specs.len(), 1, "热会话原地回退不应重启 CLI");
    // 编辑时选择的模型与思考深度在存活 CLI 上增量生效。
    let model = cli
        .iter()
        .rev()
        .find(|f| f["request"]["subtype"] == "set_model")
        .unwrap();
    assert_eq!(model["request"]["model"], "sonnet");
}

#[tokio::test(start_paused = true)]
async fn editing_on_cold_session_starts_cli_once_and_rejects_external_holder_before_spawn() {
    let mut upper = Upper::start(Arc::new(finishing_cli), true, Duration::from_secs(600));
    upper.initialize(json!({})).await;
    // 外部终端占用时在启动 CLI 之前即拒绝。
    let mut occupied = edit_request("被占用");
    occupied["history_head"] = json!("occupied");
    let err = upper.call(occupied).await;
    assert_eq!(err["subtype"], "error");
    assert_eq!(err["code"], "ESESSIONOPEN");
    assert_eq!(err["not_sent"], true);
    assert_eq!(
        lock(&upper.log.specs).len(),
        0,
        "外部占用拒绝时不得启动 CLI"
    );

    // 无外部占用时冷编辑只启动 1 次正式 CLI，直接发 rewind_conversation 并重发。
    let ok = upper.call(edit_request("冷编辑内容")).await;
    assert_eq!(ok["subtype"], "success", "{ok}");
    assert_eq!(ok["response"]["reverted"], true);
    assert_eq!(
        lock(&upper.log.specs).len(),
        1,
        "冷会话编辑应只启动 1 次 CLI"
    );
    let cli = upper.cli_log();
    assert!(
        cli.iter()
            .any(|f| f["request"]["subtype"] == "rewind_conversation")
    );
}

#[tokio::test(start_paused = true)]
async fn editing_clears_effort_resets_default_model_and_skips_stale_cold_selection() {
    // 1. 热会话当前处于 sonnet + high：编辑切回 default 模型并清除思考深度（""），必须显式下发 default 与 null。
    let mut hot = Upper::start(Arc::new(finishing_cli), false, Duration::from_secs(600));
    hot.initialize(json!({"model":"sonnet","effort":"high"}))
        .await;
    assert_eq!(
        hot.call(send_request("client-1", "first")).await["subtype"],
        "success"
    );
    hot.wait_for(|f| f["type"] == "shared_snapshot" && f["native_status"]["tempo"] == "idle")
        .await;

    let mut clear_req = edit_request("切回默认并清除思考深度");
    clear_req["model"] = json!("default");
    clear_req["effort"] = json!("");
    let res = hot.call(clear_req).await;
    assert_eq!(res["subtype"], "success", "{res}");
    let hot_cli = hot.cli_log();
    let last_model = hot_cli
        .iter()
        .rev()
        .find(|f| f["request"]["subtype"] == "set_model")
        .expect("切回 default 模型必须下发 set_model");
    assert_eq!(last_model["request"]["model"], "default");
    let last_effort = hot_cli
        .iter()
        .rev()
        .find(|f| f["request"]["subtype"] == "apply_flag_settings")
        .expect("清除思考深度必须下发 apply_flag_settings");
    assert!(
        last_effort["request"]["settings"]["effortLevel"].is_null(),
        "清除思考深度必须传 effortLevel: null，实得 {:?}",
        last_effort["request"]["settings"]
    );

    // 2. 冷会话初始为 opus + high：编辑改为 sonnet + "" 时，启动新 CLI 不得先下发旧 opus/high。
    let mut cold = Upper::start(Arc::new(finishing_cli), true, Duration::from_secs(600));
    cold.initialize(json!({"model":"opus","effort":"high"}))
        .await;
    let mut cold_req = edit_request("冷编辑切换模型并清空等级");
    cold_req["model"] = json!("sonnet");
    cold_req["effort"] = json!("");
    let cold_res = cold.call(cold_req).await;
    assert_eq!(cold_res["subtype"], "success", "{cold_res}");
    assert_eq!(lock(&cold.log.specs).len(), 1);
    let cold_cli = cold.cli_log();
    assert!(
        !cold_cli
            .iter()
            .any(|f| f["request"]["subtype"] == "set_model" && f["request"]["model"] == "opus"),
        "冷会话编辑不得在回退前先下发旧模型 opus"
    );
    assert!(
        !cold_cli
            .iter()
            .any(|f| f["request"]["subtype"] == "apply_flag_settings"),
        "冷会话编辑目标 effort 为空时不应下发旧 high 思考深度"
    );
    assert!(
        cold_cli
            .iter()
            .any(|f| f["request"]["subtype"] == "set_model" && f["request"]["model"] == "sonnet"),
        "冷会话编辑回退后应直接下发目标模型 sonnet"
    );
}

#[tokio::test(start_paused = true)]
async fn editing_is_refused_while_the_session_is_working() {
    let mut upper = Upper::standard();
    upper.initialize(json!({})).await;
    upper.send_ok("client-1", "first").await;
    let response = upper.call(edit_request("x")).await;
    assert_eq!(response["subtype"], "error");
    assert_eq!(response["code"], "EBUSY");
    assert_eq!(response["not_sent"], true);
    let reader = upper.reader_subtypes();
    assert!(
        !reader.contains(&"sdk_edit_lock_acquire".to_owned())
            && !reader.contains(&"sdk_rewind".to_owned()),
        "执行中不能回退"
    );
    assert!(!upper.cli_has_type("host_stop"));
}

#[tokio::test(start_paused = true)]
async fn a_refused_rewind_leaves_history_untouched_and_sends_nothing() {
    let mut upper = Upper::start_initialized_idle(Arc::new(finishing_cli)).await;
    let mut request = edit_request("x");
    request["native_user_id"] = json!("refuse");
    let response = upper.call(request).await;
    assert_eq!(response["subtype"], "error", "{response}");
    assert_eq!(response["code"], "ESTALE");
    assert_eq!(response["not_sent"], true, "原生明确拒绝：历史未修改");
    assert_eq!(upper.cli_user_count(), 1, "修改后的消息不能发出");
    assert!(
        upper
            .reader_log()
            .iter()
            .any(|r| r["subtype"] == "sdk_edit_lock_release" && r["rewound"] == false),
        "回退被拒后必须释放跨进程编辑锁"
    );
    assert_eq!(lock(&upper.log.specs).len(), 1, "回退失败不重启 CLI");
}

#[tokio::test(start_paused = true)]
async fn dropping_the_upper_link_closes_the_cli_connection_without_killing_work() {
    let mut upper = Upper::standard();
    upper.initialize(json!({})).await;
    upper.send_ok("client-1", "hi").await;
    let log = upper.log.clone();
    drop(upper);
    tokio::time::sleep(Duration::from_secs(1)).await;
    // 上层释放会话只是断开连接：不向宿主发 host_stop，执行中的任务由宿主继续。
    assert!(
        !lock(&log.cli)
            .iter()
            .any(|frame| frame["type"] == "host_stop")
    );
}

/// 原地 `rewind_conversation` 发出后连接断开（结果未知）：必须释放编辑锁、明确回报 `not_sent = false`，且不发送修改后的消息。
#[tokio::test(start_paused = true)]
async fn disconnected_rewind_reports_unknown_and_never_resends() {
    let drop_on_rewind: Script = Arc::new(|frame| {
        if frame["type"] == "control_request"
            && frame["request"]["subtype"] == "rewind_conversation"
        {
            // 模拟 CLI 收到 rewind_conversation 后异常退出且未回执。
            return vec![json!({"type":"host_exit","code":1,"error":"","stderr":""})];
        }
        finishing_cli(frame)
    });
    let mut upper = Upper::start_initialized_idle(drop_on_rewind).await;

    let response = upper.call(edit_request("改后的内容")).await;
    assert_eq!(response["subtype"], "error", "{response}");
    assert_eq!(
        response["not_sent"], false,
        "已发出 rewind_conversation 后断连必须按结果未知处理"
    );
    assert_eq!(
        upper.cli_user_count(),
        1,
        "结果未知时绝不得重发修改后的消息"
    );
    assert!(
        upper
            .reader_log()
            .iter()
            .any(|r| r["subtype"] == "sdk_edit_lock_release" && r["rewound"] == false),
        "断连异常路径仍须尝试释放编辑锁"
    );
}

/// 带多个 MCP 服务的实例，CLI 收到停止后还要收尾数秒；`stop_cli`（例如空闲停机或优雅关闭）
/// 必须等 CLI 真正退出（`host_exit`），不能提前关闭写端让读取器或新连接看到未退净的进程。
#[tokio::test(start_paused = true)]
async fn slow_cli_stop_waits_until_the_cli_has_really_exited_before_reopening() {
    let mut upper = Upper::build_slow(
        Arc::new(finishing_cli),
        false,
        false,
        false,
        Duration::from_secs(7),
        Duration::from_secs(600),
    );
    upper.initialize(json!({})).await;
    upper.send_ok("client-1", "first").await;
    upper.wait_idle().await;

    let stopped = upper.call(json!({"subtype":"shared_shutdown"})).await;
    assert_eq!(stopped["subtype"], "success", "{stopped}");
    let stop_seen = lock(&upper.log.stop_seen_at).expect("CLI 应收到停止请求");
    let exited = lock(&upper.log.exited_at).expect("CLI 应已退出");
    assert!(
        exited - stop_seen >= Duration::from_secs(7),
        "假 CLI 收尾 7 秒"
    );
}

/// CLI 一直不响应停止请求（既不回执也不转为空闲）：不能让用户等 60 秒后落到“未知”，
/// 要限时强制结束进程，并明确告知这是强制停止。
#[tokio::test(start_paused = true)]
async fn an_unresponsive_cli_is_force_stopped_with_a_definite_result() {
    let mut upper = Upper::start_working(interrupt_script(|_| vec![])).await;
    let started = tokio::time::Instant::now();
    let response = upper.call(json!({"subtype":"interrupt"})).await;
    let took = started.elapsed();
    assert_eq!(response["subtype"], "success", "{response}");
    assert_eq!(response["response"]["forced"], true);
    assert!(
        took >= INTERRUPT_WAIT && took < INTERRUPT_WAIT + FORCED_EXIT,
        "等满 INTERRUPT_WAIT 才强制，且在 FORCED_EXIT 内完成：{took:?}"
    );
    assert!(upper.cli_has_type("host_kill"), "必须向宿主发出强制结束");
    // 进程已结束：会话回到空闲，下一次发送用 --resume 接上原会话。
    upper.wait_idle().await;
    upper.send_ok("client-2", "again").await;
    upper.assert_resumed_respawn(2);
}

/// CLI 明确拒绝停止请求且仍在执行：同样要强制结束，而不是只给一个错误提示让用户无计可施。
#[tokio::test(start_paused = true)]
async fn a_cli_that_refuses_to_interrupt_is_force_stopped() {
    let mut upper = Upper::start_working(interrupt_script(|frame| {
        vec![failure(&frame["request_id"], "cannot interrupt")]
    }))
    .await;
    let response = upper.call(json!({"subtype":"interrupt"})).await;
    assert_eq!(response["subtype"], "success", "{response}");
    assert_eq!(response["response"]["forced"], true);
    assert!(upper.cli_has_type("host_kill"));
}

/// 回执没有到达、但 CLI 已自行报告空闲：停止已经生效，直接成功，不强制结束。
#[tokio::test(start_paused = true)]
async fn an_interrupt_is_done_once_the_session_reports_idle_even_without_a_receipt() {
    let mut upper = Upper::start_working(interrupt_script(|_| {
        vec![json!({"type":"system","subtype":"session_state_changed","state":"idle"})]
    }))
    .await;
    let started = tokio::time::Instant::now();
    let response = upper.call(json!({"subtype":"interrupt"})).await;
    assert_eq!(response["subtype"], "success", "{response}");
    assert!(response["response"]["forced"].is_null(), "{response}");
    assert!(started.elapsed() < INTERRUPT_WAIT);
    assert!(!upper.cli_has_type("host_kill"));
}

/// 正常情况：CLI 立即回执，会话稍后才转为空闲；停止成功，不强制结束。
#[tokio::test(start_paused = true)]
async fn an_acknowledged_interrupt_does_not_kill_the_cli() {
    let mut upper = Upper::start_working(Arc::new(standard_cli)).await;
    let response = upper.call(json!({"subtype":"interrupt"})).await;
    assert_eq!(response["subtype"], "success", "{response}");
    assert!(response["response"]["forced"].is_null(), "{response}");
    assert!(!upper.cli_has_type("host_kill") && !upper.cli_has_type("host_stop"));
}

/// 新建会话单次冷启快车道：`eager_cli + catalog_from_cli` 并发拉起读取器与唯一真实会话 CLI，
/// 将真实 CLI 的 `initialize` 目录（models / commands）反哺给读取器与上层响应，随后首条消息直接复用同一存活 CLI。
#[tokio::test(start_paused = true)]
async fn eager_cli_bootstraps_catalog_from_single_live_cli_and_reuses_it_for_first_send() {
    let catalog_cli: Script = Arc::new(|frame| {
        if frame["type"] == "control_request" && frame["request"]["subtype"] == "initialize" {
            return vec![success(
                &frame["request_id"],
                json!({
                    "models": [{"value": "sonnet", "displayName": "Claude Sonnet"}],
                    "commands": [{"name": "compact"}, {"name": "goal"}],
                }),
            )];
        }
        standard_cli(frame)
    });
    let mut upper = Upper::start(catalog_cli, false, Duration::from_secs(600));
    let init_resp = upper
        .call(json!({
            "subtype": "initialize",
            "eager_cli": true,
            "catalog_from_cli": true,
            "catalog": {"permissionModes": ["default", "acceptEdits"]},
            "model": "",
            "effort": "",
            "permission_mode": "default",
            "attach": false,
            "clients": {},
            "pending": [],
            "native_control": {}
        }))
        .await;
    assert_eq!(init_resp["subtype"], "success", "{init_resp}");
    let returned_catalog = &init_resp["response"];
    assert_eq!(returned_catalog["models"][0]["value"], "sonnet");
    assert_eq!(returned_catalog["commands"][0]["name"], "compact");
    assert_eq!(
        returned_catalog["permissionModes"],
        json!(["default", "acceptEdits"])
    );
    assert_eq!(
        lock(&upper.log.specs).len(),
        1,
        "初始化阶段只启动 1 个真实会话 CLI"
    );
    let reader_init = &upper.reader_log()[0];
    assert_eq!(reader_init["subtype"], "initialize");
    assert_eq!(reader_init["catalog"]["models"][0]["value"], "sonnet");
    assert_eq!(reader_init["catalog"]["commands"][1]["name"], "goal");

    upper.send_ok("client-1", "首条消息").await;
    assert_eq!(
        lock(&upper.log.specs).len(),
        1,
        "首条消息必须复用已并发拉起的唯一 CLI，不得二次冷启动"
    );
}

async fn assert_bypass_permission_settled_offline(upper: &mut Upper) {
    let applied = upper
        .wait_for(|frame| {
            frame["type"] == "shared_snapshot"
                && frame["native_status"]["sessionAlive"] == false
                && frame["native_control"]["settings"]["changes"]["permissionMode"]["state"]
                    == "applied"
        })
        .await;
    assert_eq!(
        applied["native_control"]["settings"]["permissionMode"],
        "bypassPermissions"
    );
    assert_eq!(
        applied["native_control"]["settings"]["changes"]["permissionMode"]["actual"],
        "bypassPermissions"
    );
    assert!(
        applied["native_control"]["settings"]["changes"]["permissionMode"]
            .get("reason")
            .is_none()
    );
}

#[tokio::test(start_paused = true)]
async fn bypass_permission_pending_settles_on_unexpected_cli_exit() {
    let mut upper = Upper::start_working(Arc::new(standard_cli)).await;
    request_pending_bypass_permission(&mut upper).await;

    // 模拟运行中 CLI 意外退出（不经 interrupt 重启）：对端必须立即结清 pending 并推快照。
    let _ = lock(&upper.log.cli_stop).take().unwrap().send(());
    assert_bypass_permission_settled_offline(&mut upper).await;

    // 下次发送冷启新 CLI 必须自动带上 bypassPermissions。
    assert_eq!(
        upper.call(send_request("client-2", "after-crash")).await["subtype"],
        "success"
    );
    let specs = lock(&upper.log.specs).clone();
    assert_eq!(specs.len(), 2);
    assert_eq!(
        specs[1].permission_mode.as_deref(),
        Some("bypassPermissions")
    );
}

#[tokio::test(start_paused = true)]
async fn bypass_permission_pending_settles_when_restart_ensure_cli_fails() {
    let mut upper = start_busy_peer_with_idle_on_interrupt().await;
    request_pending_bypass_permission(&mut upper).await;

    // 让权限重启阶段停止旧 CLI 后的 ensure_cli(false) 失败：旧进程已退出，不能永久停在 pending。
    *lock(&upper.log.refuse_cli_spawn) = true;
    upper.call(json!({"subtype":"interrupt"})).await;
    assert_bypass_permission_settled_offline(&mut upper).await;
    assert_eq!(
        lock(&upper.log.specs).len(),
        2,
        "应先尝试重启新 CLI，失败且确认进程不存活后离线转正"
    );
}

/// 阶段 0.6（0.6-2 / 0.6-3 / 0.6-6）：
/// - `shared_send` 返回交给 CLI 的原生 `nativeUuid` 与 `sentAtMs`；
/// - `cancel_async_message` 经 CLI 控制协议撤回未读引导，区分 `cancelled: true` / `cancelled: false` / CLI 已退出；
/// - `abandon_pending` 通知读取器清理已退回排队区的旧 `pending` 意图。
#[tokio::test(start_paused = true)]
async fn peer_send_returns_native_uuid_and_sent_at_ms_and_cancel_async_message_handles_outcomes() {
    let cancelled_set = Arc::new(StdMutex::new(std::collections::HashSet::<String>::new()));
    let cancelled_for_cli = cancelled_set.clone();
    let cli: Script = Arc::new(move |frame| {
        if frame["type"] == "control_request"
            && frame["request"]["subtype"] == "cancel_async_message"
        {
            let target = frame["request"]["message_uuid"]
                .as_str()
                .unwrap_or("")
                .to_owned();
            let can_cancel = lock(&cancelled_for_cli).contains(&target);
            if can_cancel {
                return vec![
                    json!({"type":"command_lifecycle","command_uuid":target,"state":"cancelled"}),
                    success(
                        &frame["request_id"],
                        json!({"cancelled": true, "message_uuid": target}),
                    ),
                ];
            }
            return vec![success(
                &frame["request_id"],
                json!({"cancelled": false, "message_uuid": target}),
            )];
        }
        standard_cli(frame)
    });
    let mut upper = Upper::start_working(cli).await;

    let mut steer1 = send_request("steer-1", "未读引导");
    steer1["steer"] = json!(true);
    let sent1 = upper.call(steer1).await;
    assert_eq!(sent1["subtype"], "success", "{sent1}");
    let uuid1 = sent1["response"]["nativeUuid"]
        .as_str()
        .expect("shared_send 必须返回 nativeUuid")
        .to_owned();
    assert!(!uuid1.is_empty());
    assert!(
        sent1["response"]["sentAtMs"]
            .as_u64()
            .is_some_and(|ms| ms > 0),
        "shared_send 必须返回有效 sentAtMs"
    );

    let mut steer2 = send_request("steer-2", "已被读到的引导");
    steer2["steer"] = json!(true);
    let sent2 = upper.call(steer2).await;
    let uuid2 = sent2["response"]["nativeUuid"]
        .as_str()
        .expect("第二条引导同样返回 nativeUuid")
        .to_owned();

    // 标记 uuid1 未被消费可撤回，uuid2 已被消费不可撤回。
    lock(&cancelled_set).insert(uuid1.clone());

    let cancel1 = upper
        .call(json!({"subtype":"cancel_async_message","message_uuid":uuid1}))
        .await;
    assert_eq!(cancel1["subtype"], "success", "{cancel1}");
    assert_eq!(cancel1["response"]["cancelled"], true);
    assert_eq!(cancel1["response"]["cliExited"], false);

    let cancel2 = upper
        .call(json!({"subtype":"cancel_async_message","message_uuid":uuid2}))
        .await;
    assert_eq!(cancel2["subtype"], "success", "{cancel2}");
    assert_eq!(cancel2["response"]["cancelled"], false);
    assert_eq!(cancel2["response"]["cliExited"], false);

    // 撤回后 CLI 依然存活，再调用 abandon_pending 清理读取器里的 pending 意图。
    let abandon = upper
        .call(json!({"subtype":"abandon_pending","uuid":uuid1}))
        .await;
    assert_eq!(abandon["subtype"], "success", "{abandon}");
    assert!(
        upper
            .reader_log()
            .iter()
            .any(|req| req["subtype"] == "sdk_abandon" && req["uuid"] == uuid1),
        "abandon_pending 必须通知读取器执行 sdk_abandon"
    );

    // CLI 退出后再调 cancel_async_message，必须回报 cliExited: true。
    let _ = lock(&upper.log.cli_stop).take().unwrap().send(());
    upper
        .wait_for(|f| f["type"] == "shared_snapshot" && f["native_status"]["sessionAlive"] == false)
        .await;
    let cancel_after_exit = upper
        .call(json!({"subtype":"cancel_async_message","message_uuid":uuid2}))
        .await;
    assert_eq!(
        cancel_after_exit["subtype"], "success",
        "{cancel_after_exit}"
    );
    assert_eq!(cancel_after_exit["response"]["cancelled"], false);
    assert_eq!(cancel_after_exit["response"]["cliExited"], true);
}

/// 阶段 0.6 返工（T1，防 peer 层把未连接、通道断开或 host_error 误报为 cliExited / 停止假成功）：
/// - `shared_attach` 只以 `attach_only` 探测宿主且绝不启动新 CLI，严格区分 alive / exited / unknown；
/// - 未接上宿主时若通道断开（无 host_exit），`cancel_async_message` 不得报 `cliExited: true`，`interrupt` 必须报错而非假成功；
/// - 宿主仍在但未接上时，`interrupt` 必须先 `attach_only` 接回宿主再发送 `interrupt`。
#[tokio::test(start_paused = true)]
async fn t1_peer_never_treats_detached_or_disconnected_as_cli_exited() {
    // 场景 1：宿主连不上（refuse = true，通道直接断开无 host_exit）
    let mut upper = Upper::start_with(
        Arc::new(standard_cli),
        false,
        true,
        Duration::from_secs(600),
    );
    upper.initialize(json!({})).await;
    let attach_unknown = upper.call(json!({"subtype":"shared_attach"})).await;
    assert_eq!(attach_unknown["subtype"], "success", "{attach_unknown}");
    assert_eq!(attach_unknown["response"]["cliState"], "unknown");
    assert_eq!(attach_unknown["response"]["attached"], false);
    assert!(
        lock(&upper.log.specs).iter().all(|s| s.attach_only),
        "shared_attach 绝不能启动新的 CLI"
    );

    let cancel = upper
        .call(json!({"subtype":"cancel_async_message","message_uuid":"u-1"}))
        .await;
    assert_eq!(cancel["subtype"], "success", "{cancel}");
    assert_eq!(
        cancel["response"]["cliExited"], false,
        "通道直接断开（无 host_exit）不得误判为 cliExited: true"
    );
    assert_eq!(cancel["response"]["cliState"], "unknown");
    let intr = upper.call(json!({"subtype":"interrupt"})).await;
    assert_eq!(
        intr["subtype"], "error",
        "未接上宿主且未收到 host_exit 时，interrupt 不得直接算成功：{intr}"
    );

    // 场景 2：宿主明确已退出（host_exists = false，Fake 对 attach_only 回 host_exit）
    let mut upper_exited = Upper::start(Arc::new(standard_cli), false, Duration::from_secs(600));
    upper_exited.initialize(json!({})).await;
    let attach_exited = upper_exited.call(json!({"subtype":"shared_attach"})).await;
    assert_eq!(attach_exited["subtype"], "success", "{attach_exited}");
    assert_eq!(attach_exited["response"]["cliState"], "exited");
    assert_eq!(attach_exited["response"]["attached"], false);

    // 场景 3：宿主仍在运行（host_exists = true），但 initialize 时没接（attach = false）；
    // 点停止时 interrupt 必须先 attach_only 接回宿主再发 interrupt。
    let mut upper2 = Upper::start(Arc::new(standard_cli), true, Duration::from_secs(600));
    upper2.initialize(json!({"attach":false})).await;
    assert!(upper2.cli_log().is_empty());
    let intr2 = upper2.call(json!({"subtype":"interrupt"})).await;
    assert_eq!(intr2["subtype"], "success", "{intr2}");
    assert!(
        upper2
            .cli_log()
            .iter()
            .any(|f| f["type"] == "control_request" && f["request"]["subtype"] == "interrupt"),
        "未接上但宿主仍在时，interrupt 必须先接回宿主再发 interrupt"
    );
    assert!(
        lock(&upper2.log.specs).iter().all(|s| s.attach_only),
        "interrupt 接回宿主必须只用 attach_only"
    );
}

#[tokio::test]
async fn opt046_default_idle_stop_is_five_minutes_and_upper_close_drains_promptly() {
    assert_eq!(
        super::super::IDLE_STOP,
        Duration::from_secs(5 * 60),
        "2026-12-28 OPT-046 决策 2A：Claude SDK 默认空闲回收阈值必须统一为 5 分钟"
    );
    // 上层关闭写端后，idle_loop / emit_loop / preview_loop 必须立即响应 closed_notify 退出，
    // 在 1 秒内自然闭合上层读端 EOF，绝不卡死在 30 秒 idle_loop 休眠里。
    let backend = Arc::new(Fake {
        log: Arc::new(Log::default()),
        cli: Arc::new(standard_cli),
        host_exists: false,
        refuse: false,
        lossy_hello: false,
        stop_delay: Duration::ZERO,
    });
    let (writer, reader) = super::super::connect(backend, NATIVE, false);
    let mut reader = BufReader::new(reader);
    drop(writer);
    let started = Instant::now();
    let mut buf = Vec::new();
    let read_res = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            buf.clear();
            let n = reader.read_until(b'\n', &mut buf).await.unwrap();
            if n == 0 {
                break;
            }
        }
    })
    .await;
    assert!(
        read_res.is_ok(),
        "上层关闭写端后 peer 必须在 2s 内释放读端 EOF（实耗 {:?}）",
        started.elapsed()
    );
}

#[tokio::test]
async fn opt046_2b3_peer_applies_shared_delta_and_auto_resyncs_full_snapshot_on_mismatch() {
    let mut upper = Upper::start(Arc::new(standard_cli), false, Duration::from_secs(600));
    upper.initialize(json!({})).await;
    let push_tx = lock(&upper.log.reader_push)
        .as_ref()
        .expect("reader_push 应已就绪")
        .clone();

    // 1) 推送带 (offset=100, inode=777) 的基线 FullSnapshot
    let mut base = snapshot();
    base["offset"] = json!(100);
    base["inode"] = json!(777);
    base["history_head"] = json!("h-base");
    base["messages"] = json!([
        {"type":"user","uuid":"u-1","message":{"content":"first"}}
    ]);
    push_tx.send(base).unwrap();
    let base_seen = upper
        .wait_for(|f| f["type"] == "shared_snapshot" && f["history_head"] == "h-base")
        .await;
    assert_eq!(base_seen["messages"].as_array().unwrap().len(), 1);

    // 2) 推送衔接的 AppendDelta (100 -> 220, inode=777)：不发全量历史也能在 peer 合并产出完整快照
    push_tx
        .send(json!({
            "type": "shared_delta",
            "base_offset": 100,
            "new_offset": 220,
            "inode": 777,
            "appended_messages": [
                {"type":"assistant","uuid":"a-1","message":{"content":[{"type":"text","text":"reply"}]}}
            ],
            "tail_meta": {
                "native_id": NATIVE,
                "history_head": "h-delta-1",
                "updated_at": 2200
            }
        }))
        .unwrap();
    let delta_seen = upper
        .wait_for(|f| f["type"] == "shared_snapshot" && f["history_head"] == "h-delta-1")
        .await;
    assert_eq!(delta_seen["messages"].as_array().unwrap().len(), 2);
    assert_eq!(delta_seen["messages"][1]["uuid"], "a-1");
    assert_eq!(delta_seen["updated_at"], 2200);

    // 3) 推送偏移失配的 AppendDelta (期望 220，实际 999)：绝不脏写，且自动触发 shared_sync(full_snapshot=true)
    push_tx
        .send(json!({
            "type": "shared_delta",
            "base_offset": 999,
            "new_offset": 1100,
            "inode": 777,
            "appended_messages": [
                {"type":"user","uuid":"u-corrupt","message":{"content":"corrupt"}}
            ],
            "tail_meta": {"history_head": "h-corrupt"}
        }))
        .unwrap();
    let resynced = upper
        .wait_for(|f| f["type"] == "shared_snapshot" && f["history_head"] == "h-resynced")
        .await;
    assert_eq!(resynced["messages"][0]["uuid"], "u-resynced");
    assert!(
        upper
            .reader_log()
            .iter()
            .any(|req| req["subtype"] == "shared_sync" && req["full_snapshot"] == true),
        "偏移失配必须自动触发 full_snapshot=true 全量重同步"
    );

    // 4) 模拟读取器退出后再次同步：重连 `spawn_reader` 必须携带最新已提交基线 (512, 777)
    upper.log.stop_reader().await;
    let _ = upper.call(json!({"subtype": "shared_sync"})).await;
    let cursors = lock(&upper.log.spawn_reader_cursors).clone();
    assert_eq!(cursors.len(), 2);
    assert_eq!(cursors[0], (0, 0));
    assert_eq!(cursors[1], (512, 777));
}

#[tokio::test]
async fn opt046_must1_shared_frame_too_large_suppresses_resync_storm_until_valid_snapshot() {
    let mut upper = Upper::standard();
    *lock(&upper.log.quiet_sync) = true;
    upper.initialize(json!({})).await;
    let push_tx = lock(&upper.log.reader_push)
        .clone()
        .expect("fake reader push");

    // 1) 收到单会话超 32 MiB 降级通知后，锁存降级屏障；随后收到失配 shared_delta 绝不可触发 full_snapshot 重同步风暴！
    push_tx
        .send(json!({
            "type": "shared_frame_too_large",
            "code": "ETOOLARGE",
            "http_status": 413,
            "frame_bytes": 35_000_000
        }))
        .unwrap();
    push_tx
        .send(json!({
            "type": "shared_delta",
            "base_offset": 35_000_000,
            "new_offset": 35_000_256,
            "inode": 777,
            "appended_messages": [{"type": "assistant", "uuid": "a-after-large", "message": {"content": [{"type": "text", "text": "x"}]}}],
            "tail_meta": {"native_id": NATIVE, "history_head": "a-after-large"}
        }))
        .unwrap();
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert!(
        !upper
            .reader_log()
            .iter()
            .any(|req| req["subtype"] == "shared_sync" && req["full_snapshot"] == true),
        "MUST-1：收到 shared_frame_too_large 后，失配 shared_delta 绝不可触发循环 full_snapshot 重同步风暴"
    );

    // 2) 当文件截断恢复、成功应用合法 FullSnapshot 后，降级屏障自动解除，后续失配恢复正常触发一次重同步
    let mut recovered = snapshot();
    recovered["offset"] = json!(100);
    recovered["inode"] = json!(888);
    recovered["history_head"] = json!("h-recovered");
    push_tx.send(recovered).unwrap();
    upper
        .wait_for(|f| f["type"] == "shared_snapshot" && f["history_head"] == "h-recovered")
        .await;
    push_tx
        .send(json!({
            "type": "shared_delta",
            "base_offset": 9999,
            "new_offset": 10050,
            "inode": 888,
            "appended_messages": [{"type": "user", "uuid": "u-gap", "message": {"content": "gap"}}],
            "tail_meta": {"history_head": "u-gap"}
        }))
        .unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while !upper
        .reader_log()
        .iter()
        .any(|req| req["subtype"] == "shared_sync" && req["full_snapshot"] == true)
        && tokio::time::Instant::now() < deadline
    {
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    assert!(
        upper
            .reader_log()
            .iter()
            .any(|req| req["subtype"] == "shared_sync" && req["full_snapshot"] == true),
        "恢复合法快照后，后续失配应重新放行 full_snapshot 重同步"
    );
}
