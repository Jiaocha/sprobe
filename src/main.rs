//! Sprobe agent entrypoint.

use chrono::Utc;
use clap::Parser;
use sprobe::collectors::{
    HostCollector, load_or_create_agent_id, load_state_sequence, save_state_sequence,
};
use sprobe::config::SprobeConfig;
use sprobe::exit_codes::*;
use std::path::PathBuf;
use std::process::ExitCode;
use uuid::Uuid;

#[derive(Parser, Debug)]
#[command(
    name = "sprobe",
    author,
    version,
    about = "Sprobe server probe agent - 轻量级高性能服务器指标探针",
    long_about = None
)]
pub struct CliArgs {
    /// 配置文件路径
    #[arg(short = 'c', long = "config", env = "SPROBE_CONFIG")]
    pub config: Option<PathBuf>,

    /// 校验配置后退出；成功返回 0，失败返回 2
    #[arg(long = "check-config")]
    pub check_config: bool,

    /// 校验配置并打印生效配置（脱敏）后退出
    #[arg(long = "dry-run")]
    pub dry_run: bool,

    /// 采集并输出单个 JSON 快照到 stdout 后退出
    #[arg(long = "once")]
    pub once: bool,

    /// 与 --once 联用，指定两次采样间隔（默认 1，范围 1–10）
    #[arg(long = "sample-window", default_value = "1")]
    pub sample_window: u64,

    /// 与 --once 联用，仅执行单次瞬时基线采集（不等待，差分字段为 null）
    #[arg(long = "raw")]
    pub raw: bool,

    /// 与 --once 联用，禁止读写 state.json 序号
    #[arg(long = "no-state")]
    pub no_state: bool,

    /// 输出脱敏配置摘要、能力矩阵、最近错误与 WAL 统计
    #[arg(long = "diagnose")]
    pub diagnose: bool,

    /// 重新生成持久化 agent_id
    #[arg(long = "regenerate-id")]
    pub regenerate_id: bool,

    #[cfg(windows)]
    /// Windows 专用：注册 Windows 服务
    #[arg(long = "install-service")]
    pub install_service: bool,

    #[cfg(windows)]
    /// Windows 专用：卸载 Windows 服务
    #[arg(long = "uninstall-service")]
    pub uninstall_service: bool,

    /// 配合 --uninstall-service 使用：彻底清理数据与 WAL 目录
    #[arg(long = "purge")]
    pub purge: bool,

    /// 生成标准 Linux systemd 服务单元定义内容到 stdout
    #[arg(long = "generate-systemd")]
    pub generate_systemd: bool,
}

fn main() -> ExitCode {
    let args = CliArgs::parse();

    // 加载配置
    let config_res = if let Some(ref path) = args.config {
        SprobeConfig::load_from_file(path)
    } else {
        let default_path = if cfg!(windows) {
            PathBuf::from(r"C:\ProgramData\Sprobe\config.toml")
        } else {
            PathBuf::from("/etc/sprobe/sprobe.toml")
        };
        if default_path.exists() {
            SprobeConfig::load_from_file(&default_path)
        } else {
            let default_cfg = SprobeConfig::default();
            match default_cfg.validate() {
                Ok(()) => Ok(default_cfg),
                Err(e) => Err(e),
            }
        }
    };

    let config = match config_res {
        Ok(cfg) => cfg,
        Err(err) => {
            eprintln!("配置错误: {err}");
            return ExitCode::from(EXIT_CONFIG_ERROR as u8);
        }
    };

    // --check-config: 校验配置后退出
    if args.check_config {
        println!(
            "配置文件校验通过 (schema_version = {})",
            config.schema_version
        );
        return ExitCode::from(EXIT_SUCCESS as u8);
    }

    // --dry-run: 打印脱敏配置
    if args.dry_run {
        match config.to_redacted_toml() {
            Ok(toml_str) => {
                println!("{toml_str}");
                return ExitCode::from(EXIT_SUCCESS as u8);
            }
            Err(e) => {
                eprintln!("序列化配置失败: {e}");
                return ExitCode::from(EXIT_CONFIG_ERROR as u8);
            }
        }
    }

    // --generate-systemd: 生成 systemd unit
    if args.generate_systemd {
        let config_arg = args.config.as_ref().map(|p| p.to_string_lossy());
        let unit_content = sprobe::cli::generate_systemd_unit(None, config_arg.as_deref());
        println!("{unit_content}");
        return ExitCode::from(EXIT_SUCCESS as u8);
    }

    #[cfg(windows)]
    // --install-service: 注册 Windows 服务
    if args.install_service {
        match sprobe::cli::install_windows_service(args.config.as_deref()) {
            Ok(()) => return ExitCode::from(EXIT_SUCCESS as u8),
            Err(e) => {
                eprintln!("[ERROR] {e}");
                return ExitCode::from(EXIT_RUNTIME_ERROR as u8);
            }
        }
    }

    #[cfg(windows)]
    // --uninstall-service: 卸载 Windows 服务
    if args.uninstall_service {
        let data_dir = PathBuf::from(&config.storage.wal.dir);
        match sprobe::cli::uninstall_windows_service(args.purge, Some(&data_dir)) {
            Ok(()) => return ExitCode::from(EXIT_SUCCESS as u8),
            Err(e) => {
                eprintln!("[ERROR] {e}");
                return ExitCode::from(EXIT_RUNTIME_ERROR as u8);
            }
        }
    }

    // --diagnose: 诊断包
    if args.diagnose {
        let wal_dir = PathBuf::from(&config.storage.wal.dir);
        match sprobe::cli::generate_diagnose_package(&config, &wal_dir) {
            Ok(diag) => {
                let json_str = serde_json::to_string_pretty(&diag).unwrap_or_default();
                println!("{json_str}");
                return ExitCode::from(EXIT_SUCCESS as u8);
            }
            Err(e) => {
                eprintln!("[ERROR] 生成诊断包失败: {e}");
                return ExitCode::from(EXIT_RUNTIME_ERROR as u8);
            }
        }
    }

    // --regenerate-id: 重置并持久化新 agent_id
    if args.regenerate_id {
        let data_dir = PathBuf::from(&config.storage.wal.dir);
        let id_file = data_dir.join("agent_id");
        let new_id = Uuid::new_v4();
        let _ = std::fs::create_dir_all(&data_dir);
        if let Err(e) = std::fs::write(&id_file, new_id.to_string()) {
            eprintln!("[ERROR] 保存新 agent_id 失败: {e}");
            return ExitCode::from(EXIT_RUNTIME_ERROR as u8);
        }
        println!(
            "[SUCCESS] 已生成并持久化新 agent_id: {new_id} ({})",
            id_file.display()
        );
        return ExitCode::from(EXIT_SUCCESS as u8);
    }

    // --once: 单次快照真实采集输出
    if args.once {
        eprintln!(
            "[INFO] 正在以单次采样模式运行 (sample_window: {}s, raw: {}, no_state: {})...",
            args.sample_window, args.raw, args.no_state
        );

        let data_dir = PathBuf::from(&config.storage.wal.dir);
        let agent_id = load_or_create_agent_id(&data_dir, !args.no_state);
        let instance_id = Uuid::new_v4();
        let sequence = if args.no_state {
            1
        } else {
            let next = load_state_sequence(&data_dir, &config.agent.state_file) + 1;
            save_state_sequence(&data_dir, &config.agent.state_file, next);
            next
        };

        let mut collector = HostCollector::new();
        if !args.raw && args.sample_window > 0 {
            collector.warmup(&config);
            std::thread::sleep(std::time::Duration::from_secs(args.sample_window));
        }

        let mut traffic_mgr = if args.no_state {
            sprobe::collectors::network::CycleTrafficManager::new(
                config.network.cycle.cycle_start_day,
            )
        } else {
            sprobe::collectors::network::CycleTrafficManager::load_or_init(
                &data_dir,
                config.network.cycle.cycle_start_day,
            )
        };
        let mut health_engine = sprobe::health::HealthEngine::new(config.health.clone())
            .with_traffic_warning_ratio(config.network.cycle.warning_ratio);

        let persist_dir = (!args.no_state).then_some(data_dir.as_path());
        let snapshot = match collector.collect_snapshot(
            sequence,
            args.raw,
            agent_id,
            instance_id,
            &config,
            &mut health_engine,
            &mut traffic_mgr,
            persist_dir,
            0,
            false,
        ) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("[ERROR] 单次快照采集失败: {e}");
                return ExitCode::from(EXIT_RUNTIME_ERROR as u8);
            }
        };

        let json_str = serde_json::to_string_pretty(&snapshot).expect("序列化真实快照失败");
        println!("{json_str}");
        return ExitCode::from(EXIT_SUCCESS as u8);
    }

    // 常规常驻模式
    println!(
        "[INFO] Sprobe agent v{} 启动中 (按 Ctrl+C 退出)...",
        env!("CARGO_PKG_VERSION")
    );

    // 0. 校验平台支持性与前置条件（退出码 4 / 5）
    if let Err((code, msg)) = sprobe::cli::check_runtime_prerequisites(&config) {
        eprintln!("[ERROR] {msg}");
        return ExitCode::from(code as u8);
    }

    // 1. 获取单实例独占锁（退出码 3）
    let data_dir = PathBuf::from(&config.storage.wal.dir);
    let _instance_lock = match sprobe::cli::InstanceLock::acquire(&data_dir) {
        Ok(lock) => lock,
        Err(sprobe::cli::LockError::AlreadyRunning) => {
            eprintln!(
                "[ERROR] 同数据目录 ({}) 已有 Sprobe 实例运行，拒绝重复启动",
                data_dir.display()
            );
            return ExitCode::from(EXIT_ALREADY_RUNNING as u8);
        }
        Err(sprobe::cli::LockError::Io(e)) => {
            eprintln!("[ERROR] 获取单实例锁失败: {e}");
            return ExitCode::from(EXIT_RUNTIME_ERROR as u8);
        }
    };

    // 2. 确定 agent_id 与 instance_id
    let agent_id = load_or_create_agent_id(&data_dir, true);
    let instance_id = Uuid::new_v4();
    println!(
        "[INFO] 探针身份: agent_id={}, instance_id={}",
        agent_id, instance_id
    );

    // 3. 初始化 WAL 并恢复未确认快照（自动隔离损坏段）
    let mut wal_mgr = match sprobe::wal::WalManager::open_with_max_age(
        &data_dir,
        config.storage.wal.max_bytes,
        config.storage.wal.max_age_seconds,
        &config.storage.wal.fsync,
    ) {
        Ok(w) => w,
        Err(e) => {
            eprintln!("[ERROR] 打开 WAL 存储失败: {e}");
            return ExitCode::from(EXIT_RUNTIME_ERROR as u8);
        }
    };

    let (recovered_wal, corrupt_count) = wal_mgr.recover_and_quarantine().unwrap_or_default();
    if corrupt_count > 0 {
        eprintln!("[WARN] 检测到 {corrupt_count} 个损坏 WAL 分段，已移入 quarantine/ 隔离");
    }
    if !recovered_wal.is_empty() {
        println!("[INFO] 从 WAL 恢复了 {} 个待重放快照", recovered_wal.len());
    }

    let initial_acked_seq = wal_mgr.acked_sequence();
    let initial_wal_pending = wal_mgr.pending_count();
    let initial_wal_bytes = wal_mgr.total_bytes();
    let wal_arc = std::sync::Arc::new(std::sync::Mutex::new(wal_mgr));

    // 4. 初始化上报客户端
    let push_client = if config.output.push.enabled {
        let token = if !config.output.push.token_file.is_empty() {
            std::fs::read_to_string(&config.output.push.token_file)
                .ok()
                .map(|s| s.trim().to_string())
        } else {
            None
        }
        .or_else(|| std::env::var("SPROBE_TOKEN").ok());

        match sprobe::output::push::PushClient::new(&config.output.push, token) {
            Ok(c) => Some(std::sync::Arc::new(c)),
            Err(e) => {
                eprintln!("[WARN] 初始化 PushClient 失败: {e}");
                None
            }
        }
    } else {
        None
    };

    // 5. 设置信号监听（条件变量瞬时唤醒 + 二次信号强退）
    let scheduler = sprobe::scheduler::Scheduler::new(config.collect.clone());
    let stop_signal = sprobe::scheduler::StopSignal::new();
    let push_wake = std::sync::Arc::new((std::sync::Mutex::new(false), std::sync::Condvar::new()));

    let stop_sig_clone = stop_signal.clone();
    let push_wake_sig = std::sync::Arc::clone(&push_wake);
    let signal_hits = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    if let Err(e) = ctrlc::set_handler(move || {
        let hits = signal_hits.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        if hits >= 1 {
            eprintln!("\n[WARN] 收到第二次退出信号，立即退出");
            std::process::exit(EXIT_RUNTIME_ERROR);
        }
        println!("\n[INFO] 接收到退出信号，正在优雅关闭探针...");
        stop_sig_clone.trigger();
        let (lock, cvar) = &*push_wake_sig;
        if let Ok(mut woken) = lock.lock() {
            *woken = true;
            cvar.notify_all();
        }
    }) {
        eprintln!("[WARN] 无法设置信号处理器: {e}");
    }

    // 6. 初始化统一真实采集引擎并预热第 0 轮基线
    let mut collector = HostCollector::new();
    println!("[INFO] 执行第 0 轮基线采样...");
    collector.warmup(&config);

    let mut sequence: u64 =
        initial_acked_seq.max(load_state_sequence(&data_dir, &config.agent.state_file));
    let interval = std::time::Duration::from_secs(config.collect.fast_interval_seconds);

    let mut traffic_mgr = sprobe::collectors::network::CycleTrafficManager::load_or_init(
        &data_dir,
        config.network.cycle.cycle_start_day,
    );

    // 7. 启动嵌入式 Prometheus & 本地微型 HTTP 服务（阻塞 accept，零忙轮询）
    let http_state = sprobe::http::HttpServerState {
        latest_snapshot: std::sync::Arc::new(std::sync::RwLock::new(None)),
        ready: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true)),
        warmup: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true)),
        commit: env!("CARGO_PKG_VERSION").to_string(),
        wal_snapshots: std::sync::Arc::new(std::sync::RwLock::new(initial_wal_pending)),
        wal_bytes: std::sync::Arc::new(std::sync::RwLock::new(initial_wal_bytes)),
    };

    let http_server_handle = if config.output.prometheus.enabled {
        match sprobe::http::start_http_server(
            &config.output.prometheus,
            config.metrics.namespace.clone(),
            http_state.clone(),
        ) {
            Ok(h) => {
                println!(
                    "[INFO] Prometheus & 本地 HTTP 服务已启动: http://{}{}",
                    config.output.prometheus.listen, config.output.prometheus.path
                );
                Some(h)
            }
            Err(e) => {
                eprintln!("[WARN] 启动 Prometheus HTTP 服务失败: {e}");
                None
            }
        }
    } else {
        None
    };

    // 8. 共享无锁原子状态与三通道隔离线程（采集 / 推送 / 心跳）
    let wal_pending_atomic =
        std::sync::Arc::new(std::sync::atomic::AtomicU64::new(initial_wal_pending));
    let push_auth_failed_atomic = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let latest_sequence_atomic = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(sequence));
    let latest_health_code_atomic = std::sync::Arc::new(std::sync::atomic::AtomicU8::new(0));
    let agent_start_instant = std::time::Instant::now();

    let (snap_tx, snap_rx) = std::sync::mpsc::sync_channel::<sprobe::snapshot::Snapshot>(64);

    // 通道 2：独立推送线程（组批 + 退避 + 熔断 + WAL 有序回放）
    let push_handle = push_client.as_ref().map(|client| {
        let client = std::sync::Arc::clone(client);
        let push_cfg = config.output.push.clone();
        let wal = std::sync::Arc::clone(&wal_arc);
        let stop = stop_signal.clone();
        let wake = std::sync::Arc::clone(&push_wake);
        let auth_failed = std::sync::Arc::clone(&push_auth_failed_atomic);
        let wal_pending_shared = std::sync::Arc::clone(&wal_pending_atomic);
        let http_st = http_state.clone();

        std::thread::spawn(move || {
            let mut pipeline =
                sprobe::output::PushPipeline::new(&push_cfg, agent_id, instance_id, recovered_wal);
            let poll_sleep = std::time::Duration::from_secs(push_cfg.interval_seconds.clamp(1, 5));

            loop {
                while let Ok(snap) = snap_rx.try_recv() {
                    pipeline.enqueue(snap);
                }

                let wal_pending_now = wal.lock().map(|w| w.pending_count()).unwrap_or(0);
                if wal_pending_now > pipeline.in_memory_pending() as u64 {
                    pipeline.mark_wal_backlog();
                }

                let outcome = pipeline.tick(&*client, &wal, false);
                auth_failed.store(pipeline.is_auth_failed(), std::sync::atomic::Ordering::SeqCst);

                if let Ok(guard) = wal.lock() {
                    let pending = guard.pending_count();
                    let bytes = guard.total_bytes();
                    wal_pending_shared.store(pending, std::sync::atomic::Ordering::SeqCst);
                    *http_st.wal_snapshots.write().unwrap() = pending;
                    *http_st.wal_bytes.write().unwrap() = bytes;
                }

                let mut push_again_immediately = false;
                match outcome {
                    sprobe::output::TickOutcome::Sent {
                        seq_first,
                        seq_last,
                        accepted,
                        duplicates,
                        ..
                    } => {
                        println!(
                            "[PUSH] 快照批次 seq={}..{} 已推送确认 (accepted={}, duplicates={})",
                            seq_first, seq_last, accepted, duplicates
                        );
                        if pipeline.in_memory_pending() >= push_cfg.batch_max_snapshots.max(1)
                            || wal_pending_shared.load(std::sync::atomic::Ordering::SeqCst) > 0
                        {
                            push_again_immediately = true;
                        }
                    }
                    sprobe::output::TickOutcome::AuthFailed => {
                        eprintln!("[ERROR] 推送认证失败 (401/403)，已锁存 critical 并停止重试");
                    }
                    sprobe::output::TickOutcome::ConflictDropped {
                        seq_first,
                        seq_last,
                    } => {
                        eprintln!(
                            "[WARN] 批次 seq={}..{} 发生 409 冲突，已跳过避免重复重试",
                            seq_first, seq_last
                        );
                    }
                    sprobe::output::TickOutcome::TransientError {
                        status_or_kind,
                        retry_in_secs,
                        circuit_opened,
                    } => {
                        eprintln!(
                            "[WARN] 推送临时失败 ({status_or_kind})，将在 {retry_in_secs}s 后重试 (熔断开启={circuit_opened})"
                        );
                    }
                    sprobe::output::TickOutcome::PermanentRejected {
                        seq_first,
                        seq_last,
                        status,
                    } => {
                        eprintln!(
                            "[WARN] 批次 seq={}..{} 永久被拒 (HTTP {status})，已隔离到 WAL rejected/",
                            seq_first, seq_last
                        );
                    }
                    _ => {}
                }

                if stop.is_stopped() {
                    break;
                }
                if push_again_immediately {
                    continue;
                }

                let (lock, cvar) = &*wake;
                let mut guard = lock.lock().unwrap();
                while !*guard && !stop.is_stopped() {
                    let (g, res) = cvar.wait_timeout(guard, poll_sleep).unwrap();
                    guard = g;
                    if res.timed_out() {
                        break;
                    }
                }
                *guard = false;
                if stop.is_stopped() {
                    break;
                }
            }

            // 优雅停机：最后尝试排空并强制刷新在途批次
            while let Ok(snap) = snap_rx.try_recv() {
                pipeline.enqueue(snap);
            }
            let _ = pipeline.tick(&*client, &wal, true);
        })
    });

    // 通道 3：独立心跳线程（不阻塞采集或推送退避/熔断）
    let heartbeat_handle = push_client.as_ref().map(|client| {
        let client = std::sync::Arc::clone(client);
        let hb_interval =
            std::time::Duration::from_secs(config.output.push.heartbeat_interval_seconds.max(1));
        let stop = stop_signal.clone();
        let seq_shared = std::sync::Arc::clone(&latest_sequence_atomic);
        let wal_pending_shared = std::sync::Arc::clone(&wal_pending_atomic);
        let health_code_shared = std::sync::Arc::clone(&latest_health_code_atomic);
        let warmup_shared = std::sync::Arc::clone(&http_state.warmup);

        std::thread::spawn(move || {
            while !stop.wait_or_stop(hb_interval) {
                let code = health_code_shared.load(std::sync::atomic::Ordering::SeqCst);
                let health_status = match code {
                    0 => sprobe::snapshot::HealthStatus::Ok,
                    1 => sprobe::snapshot::HealthStatus::Degraded,
                    2 => sprobe::snapshot::HealthStatus::Critical,
                    _ => sprobe::snapshot::HealthStatus::Unknown,
                };
                let is_warmup = warmup_shared.load(std::sync::atomic::Ordering::SeqCst);
                let hb_req = sprobe::output::HeartbeatRequest {
                    schema_version: "1.0".to_string(),
                    agent_id,
                    instance_id,
                    sent_at: Utc::now(),
                    uptime_seconds: agent_start_instant.elapsed().as_secs_f64(),
                    ready: true,
                    warmup: is_warmup,
                    health_status,
                    health_status_code: code,
                    last_sequence: seq_shared.load(std::sync::atomic::Ordering::SeqCst),
                    wal_snapshots: wal_pending_shared.load(std::sync::atomic::Ordering::SeqCst),
                };
                match client.send_heartbeat(&hb_req) {
                    Ok(_) => {
                        println!("[HEARTBEAT] 独立心跳已成功发送");
                    }
                    Err(e) => {
                        eprintln!("[WARN] 独立心跳发送失败: {e}");
                    }
                }
            }
        })
    });

    println!(
        "[INFO] 探针已就绪，调度周期: {}s, 推送目标: {}",
        config.collect.fast_interval_seconds, config.output.push.endpoint
    );

    let mut health_engine = sprobe::health::HealthEngine::new(config.health.clone())
        .with_traffic_warning_ratio(config.network.cycle.warning_ratio);

    // 通道 1：主采集调度循环（使用 CAS 防重入与 Condvar 等待，完全不受推送阻塞影响）
    while !stop_signal.wait_or_stop(interval) {
        let auth_failed_now = push_auth_failed_atomic.load(std::sync::atomic::Ordering::SeqCst);
        let wal_pending_now = wal_pending_atomic.load(std::sync::atomic::Ordering::SeqCst);

        scheduler.tick_fast(|| {
            sequence += 1;
            save_state_sequence(&data_dir, &config.agent.state_file, sequence);

            let snapshot = match collector.collect_snapshot(
                sequence,
                false,
                agent_id,
                instance_id,
                &config,
                &mut health_engine,
                &mut traffic_mgr,
                Some(&data_dir),
                wal_pending_now,
                auth_failed_now,
            ) {
                Ok(s) => s,
                Err(e) => {
                    eprintln!("[WARN] 本轮快照采集失败: {e}");
                    return;
                }
            };

            latest_sequence_atomic.store(sequence, std::sync::atomic::Ordering::SeqCst);
            latest_health_code_atomic.store(
                snapshot.health.status_code,
                std::sync::atomic::Ordering::SeqCst,
            );

            // 更新 HTTP 服务端状态
            http_state
                .warmup
                .store(false, std::sync::atomic::Ordering::SeqCst);
            *http_state.latest_snapshot.write().unwrap() = Some(snapshot.clone());

            // 先写 WAL（短锁无网络 I/O）
            if let Ok(mut guard) = wal_arc.lock() {
                if let Err(e) = guard.append_snapshot(&snapshot) {
                    eprintln!("[ERROR] 写入 WAL 失败: {e}");
                }
                let pending = guard.pending_count();
                let bytes = guard.total_bytes();
                wal_pending_atomic.store(pending, std::sync::atomic::Ordering::SeqCst);
                *http_state.wal_snapshots.write().unwrap() = pending;
                *http_state.wal_bytes.write().unwrap() = bytes;
            }

            // 投入有界队列并唤醒推送线程；队列满时 WAL 已落盘，不会丢数据也不会阻塞采集
            let _ = snap_tx.try_send(snapshot);
            let (lock, cvar) = &*push_wake;
            if let Ok(mut woken) = lock.lock() {
                *woken = true;
                cvar.notify_one();
            }
        });
    }

    // 优雅退出：按预算停止后台线程、HTTP 服务并刷盘 WAL
    if let Some(h) = push_handle {
        let _ = h.join();
    }
    if let Some(h) = heartbeat_handle {
        let _ = h.join();
    }
    if let Some(handle) = http_server_handle {
        println!("[INFO] 正在关闭本地 HTTP 服务...");
        handle.stop();
    }
    println!("[INFO] 正在同步 WAL 数据...");
    if let Ok(mut guard) = wal_arc.lock() {
        let _ = guard.sync();
    }
    println!("[INFO] Sprobe agent 已安全停止。");
    ExitCode::from(EXIT_SUCCESS as u8)
}
