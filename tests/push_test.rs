use chrono::Utc;
use sprobe::config::PushConfig;
use sprobe::output::{IngestBatch, PushClient};
use sprobe::snapshot::Snapshot;
use std::process::{Child, Command};
use std::time::Duration;
use uuid::Uuid;

struct MockServerGuard {
    child: Child,
}

impl Drop for MockServerGuard {
    fn drop(&mut self) {
        let _ = self.child.kill();
    }
}

#[test]
fn test_push_batch_to_mock_ingest() {
    // 动态选取随机可用端口
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("无法绑定临时端口");
    let port = listener.local_addr().unwrap().port();
    drop(listener); // 释放端口供 node 使用

    // 启动本地 mock ingest
    let child = match Command::new("node")
        .arg("scripts/mock_ingest.mjs")
        .arg(port.to_string())
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            eprintln!("[SKIP] 系统未检测到 node 环境或执行失败: {e}");
            return;
        }
    };

    let _guard = MockServerGuard { child };

    // 轮询等待服务监听就绪，最多等待 5 秒
    let start_wait = std::time::Instant::now();
    let mut server_ready = false;
    while start_wait.elapsed() < Duration::from_secs(5) {
        if std::net::TcpStream::connect(format!("127.0.0.1:{port}")).is_ok() {
            server_ready = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }

    if !server_ready {
        eprintln!("[SKIP] Mock 服务在 5 秒内未就绪，跳过测试");
        return;
    }

    // 读取黄金快照
    let fixture_str = include_str!("fixtures/golden_snapshot_v1_0.json");
    let golden_snapshot: Snapshot = serde_json::from_str(fixture_str).unwrap();

    let push_config = PushConfig {
        endpoint: format!("http://127.0.0.1:{port}/api/v1/ingest"),
        gzip: true,
        allow_insecure: true,
        tls_insecure_skip_verify: true,
        ..Default::default()
    };

    let client = PushClient::new(&push_config, Some("test-bearer-token".to_string()))
        .expect("初始化 PushClient 失败");

    let batch = IngestBatch {
        schema_version: "1.0".to_string(),
        batch_id: Uuid::new_v4(),
        agent_id: golden_snapshot.agent.agent_id,
        instance_id: golden_snapshot.agent.instance_id,
        created_at: Utc::now(),
        sequence_first: 100,
        sequence_last: 100,
        snapshot_count: 1,
        snapshots: vec![golden_snapshot],
    };

    // 1. 首次推送验证
    let res = client.send_batch(&batch).expect("首次推送请求失败");
    assert_eq!(res.status, "accepted");
    assert_eq!(res.accepted, 1);
    assert_eq!(res.duplicates, 0);

    // 2. 幂等重复推送验证
    let second_res = client.send_batch(&batch).expect("二次推送请求失败");
    assert_eq!(second_res.status, "accepted");
    assert_eq!(second_res.accepted, 0);
    assert_eq!(second_res.duplicates, 1);
}

#[test]
fn test_push_pipeline_batching_retry_circuit_auth_and_wal_replay() {
    use reqwest::StatusCode;
    use sprobe::output::{
        CircuitState, IngestSuccessResponse, PushError, PushPipeline, PushTransport, TickOutcome,
    };
    use sprobe::wal::WalManager;
    use std::collections::VecDeque;
    use std::sync::Mutex;
    use tempfile::tempdir;

    struct ScriptedTransport {
        responses: Mutex<VecDeque<Result<IngestSuccessResponse, PushError>>>,
        seen_batches: Mutex<Vec<IngestBatch>>,
    }

    impl ScriptedTransport {
        fn new(items: Vec<Result<IngestSuccessResponse, PushError>>) -> Self {
            Self {
                responses: Mutex::new(items.into()),
                seen_batches: Mutex::new(Vec::new()),
            }
        }
    }

    impl PushTransport for ScriptedTransport {
        fn send_batch(&self, batch: &IngestBatch) -> Result<IngestSuccessResponse, PushError> {
            self.seen_batches.lock().unwrap().push(batch.clone());
            self.responses
                .lock()
                .unwrap()
                .pop_front()
                .unwrap_or_else(|| {
                    Ok(IngestSuccessResponse {
                        schema_version: "1.0".to_string(),
                        status: "accepted".to_string(),
                        batch_id: batch.batch_id,
                        accepted: batch.snapshot_count,
                        duplicates: 0,
                        rejected: Vec::new(),
                        server_time: Utc::now().to_rfc3339(),
                    })
                })
        }
    }

    let dir = tempdir().unwrap();
    let wal_mutex = Mutex::new(WalManager::open(dir.path(), 10 * 1024 * 1024, "never").unwrap());
    let fixture_str = include_str!("fixtures/golden_snapshot_v1_0.json");
    let base_snap: Snapshot = serde_json::from_str(fixture_str).unwrap();
    let make_snap = |seq: u64| -> Snapshot {
        let mut s = base_snap.clone();
        s.sequence = seq;
        s.snapshot_id = Uuid::new_v4();
        s
    };

    let push_cfg = PushConfig {
        batch_max_snapshots: 3,
        batch_max_bytes: 1024 * 1024,
        interval_seconds: 30,
        ..Default::default()
    };

    // 1. 组批验证：低于 3 条时保持 Buffering，达到 3 条时整批发送并推进 WAL 水位
    let transport_ok = ScriptedTransport::new(vec![]);
    let mut pipeline = PushPipeline::new(
        &push_cfg,
        base_snap.agent.agent_id,
        base_snap.agent.instance_id,
        Vec::new(),
    );
    for seq in 1..=2 {
        let snap = make_snap(seq);
        wal_mutex.lock().unwrap().append_snapshot(&snap).unwrap();
        pipeline.enqueue(snap);
        assert!(matches!(
            pipeline.tick(&transport_ok, &wal_mutex, false),
            TickOutcome::Buffering { .. }
        ));
    }
    let snap3 = make_snap(3);
    wal_mutex.lock().unwrap().append_snapshot(&snap3).unwrap();
    pipeline.enqueue(snap3);
    match pipeline.tick(&transport_ok, &wal_mutex, false) {
        TickOutcome::Sent {
            seq_first,
            seq_last,
            accepted,
            ..
        } => {
            assert_eq!(seq_first, 1);
            assert_eq!(seq_last, 3);
            assert_eq!(accepted, 3);
        }
        other => panic!("预期 Sent，实际得到 {:?}", other),
    }
    assert_eq!(wal_mutex.lock().unwrap().acked_sequence(), 3);
    assert_eq!(wal_mutex.lock().unwrap().pending_count(), 0);

    // 2. 401 锁存认证失败测试
    let transport_401 = ScriptedTransport::new(vec![Err(PushError::ServerError {
        status: StatusCode::UNAUTHORIZED,
        body: "bad token".to_string(),
        retry_after_seconds: None,
    })]);
    let snap4 = make_snap(4);
    wal_mutex.lock().unwrap().append_snapshot(&snap4).unwrap();
    pipeline.enqueue(snap4);
    assert_eq!(
        pipeline.tick(&transport_401, &wal_mutex, true),
        TickOutcome::AuthFailed
    );
    assert!(pipeline.is_auth_failed());
    // 锁存期间不会继续打服务端
    assert_eq!(
        pipeline.tick(&transport_401, &wal_mutex, true),
        TickOutcome::AuthFailed
    );
    assert_eq!(transport_401.seen_batches.lock().unwrap().len(), 1);

    // 3. 409 Conflict 不重试且推进水位，400 永久错误隔离到 rejected/
    pipeline.reset_auth_latch();
    let transport_409_400 = ScriptedTransport::new(vec![
        Err(PushError::ServerError {
            status: StatusCode::CONFLICT,
            body: "conflict".to_string(),
            retry_after_seconds: None,
        }),
        Err(PushError::ServerError {
            status: StatusCode::BAD_REQUEST,
            body: "bad schema".to_string(),
            retry_after_seconds: None,
        }),
    ]);
    assert!(matches!(
        pipeline.tick(&transport_409_400, &wal_mutex, true),
        TickOutcome::ConflictDropped {
            seq_first: 4,
            seq_last: 4
        }
    ));
    assert_eq!(wal_mutex.lock().unwrap().acked_sequence(), 4);

    let snap5 = make_snap(5);
    wal_mutex.lock().unwrap().append_snapshot(&snap5).unwrap();
    pipeline.enqueue(snap5);
    assert!(matches!(
        pipeline.tick(&transport_409_400, &wal_mutex, true),
        TickOutcome::PermanentRejected { status: 400, .. }
    ));
    assert_eq!(wal_mutex.lock().unwrap().acked_sequence(), 5);
    assert!(dir.path().join("rejected").exists());

    // 4. 5xx 退避重试 + 复用同一 batch_id + 5 次连败开启熔断器 + 半开探测恢复后 WAL 重放
    let transport_500 = ScriptedTransport::new(vec![
        Err(PushError::ServerError {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            body: "err1".to_string(),
            retry_after_seconds: None,
        }),
        Err(PushError::ServerError {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            body: "err2".to_string(),
            retry_after_seconds: None,
        }),
        Err(PushError::ServerError {
            status: StatusCode::BAD_GATEWAY,
            body: "err3".to_string(),
            retry_after_seconds: None,
        }),
        Err(PushError::ServerError {
            status: StatusCode::SERVICE_UNAVAILABLE,
            body: "err4".to_string(),
            retry_after_seconds: None,
        }),
        Err(PushError::ServerError {
            status: StatusCode::GATEWAY_TIMEOUT,
            body: "err5".to_string(),
            retry_after_seconds: None,
        }),
    ]);
    let snap6 = make_snap(6);
    wal_mutex.lock().unwrap().append_snapshot(&snap6).unwrap();
    pipeline.enqueue(snap6);

    let mut clock = std::time::Instant::now();
    // 第 1 败 -> 1s 退避
    assert!(matches!(
        pipeline.tick_at(&transport_500, &wal_mutex, true, clock),
        TickOutcome::TransientError {
            retry_in_secs: 1,
            circuit_opened: false,
            ..
        }
    ));
    // 退避未到前跳过发送
    assert_eq!(
        pipeline.tick_at(&transport_500, &wal_mutex, true, clock),
        TickOutcome::WaitingBackoff
    );
    // 第 2 败 -> 2s 退避
    clock += Duration::from_secs(1);
    assert!(matches!(
        pipeline.tick_at(&transport_500, &wal_mutex, true, clock),
        TickOutcome::TransientError {
            retry_in_secs: 2,
            circuit_opened: false,
            ..
        }
    ));
    // 第 3 败 -> 4s 退避
    clock += Duration::from_secs(2);
    assert!(matches!(
        pipeline.tick_at(&transport_500, &wal_mutex, true, clock),
        TickOutcome::TransientError {
            retry_in_secs: 4,
            circuit_opened: false,
            ..
        }
    ));
    // 第 4 败 -> 8s 退避
    clock += Duration::from_secs(4);
    assert!(matches!(
        pipeline.tick_at(&transport_500, &wal_mutex, true, clock),
        TickOutcome::TransientError {
            retry_in_secs: 8,
            circuit_opened: false,
            ..
        }
    ));
    // 第 5 败 -> 开启熔断 30s
    clock += Duration::from_secs(8);
    assert!(matches!(
        pipeline.tick_at(&transport_500, &wal_mutex, true, clock),
        TickOutcome::TransientError {
            retry_in_secs: 30,
            circuit_opened: true,
            ..
        }
    ));
    assert!(matches!(
        pipeline.circuit_state(),
        CircuitState::Open { .. }
    ));

    // 所有 5 次重试均使用同一个 batch_id
    let sent_attempts = transport_500.seen_batches.lock().unwrap();
    assert_eq!(sent_attempts.len(), 5);
    assert!(
        sent_attempts
            .iter()
            .all(|b| b.batch_id == sent_attempts[0].batch_id),
        "重试必须复用同一个请求级幂等 batch_id"
    );
    drop(sent_attempts);

    // 熔断打开期间禁止发包
    assert_eq!(
        pipeline.tick_at(&transport_500, &wal_mutex, true, clock),
        TickOutcome::CircuitOpen
    );

    // 30s 后进入 HalfOpen 探测成功，闭合熔断并确认水位推进
    clock += Duration::from_secs(30);
    assert!(matches!(
        pipeline.tick_at(&transport_500, &wal_mutex, true, clock),
        TickOutcome::Sent {
            seq_first: 6,
            seq_last: 6,
            ..
        }
    ));
    assert_eq!(pipeline.circuit_state(), CircuitState::Closed);
    assert_eq!(wal_mutex.lock().unwrap().acked_sequence(), 6);
    assert_eq!(wal_mutex.lock().unwrap().pending_count(), 0);
}
