use sprobe::cli::{generate_diagnose_package, generate_systemd_unit};
use sprobe::config::SprobeConfig;
use tempfile::tempdir;

#[test]
fn test_generate_systemd_unit() {
    let unit = generate_systemd_unit(Some("/usr/bin/sprobe"), Some("/etc/sprobe/custom.toml"));

    assert!(unit.contains("ExecStart=/usr/bin/sprobe --config /etc/sprobe/custom.toml"));
    assert!(unit.contains("ProtectSystem=strict"));
    assert!(unit.contains("Restart=on-failure"));
    assert!(unit.contains("TimeoutStopSec=25s"));
    assert!(unit.contains("UMask=0027"));
    assert!(unit.contains("RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK"));
}

#[test]
fn test_diagnose_package_redacted() {
    let dir = tempdir().unwrap();
    let config = SprobeConfig::default();

    let diag = generate_diagnose_package(&config, dir.path()).expect("生成诊断包失败");

    assert_eq!(diag.agent_version, env!("CARGO_PKG_VERSION"));
    assert_eq!(diag.wal.dir, dir.path().display().to_string());
    assert_eq!(diag.wal.pending_count, 0);

    // 检查脱敏配置中不含密钥
    let json_str = serde_json::to_string(&diag).unwrap();
    assert!(!json_str.contains("bearer "));
    assert!(!json_str.contains("secret"));
    assert!(json_str.contains("\"capabilities\""));
}

#[test]
fn test_instance_lock_and_prerequisite_exit_codes() {
    use sprobe::cli::{InstanceLock, LockError, check_runtime_prerequisites};
    use sprobe::exit_codes::EXIT_PREREQUISITE_FAILED;

    let dir = tempdir().unwrap();
    let lock1 = InstanceLock::acquire(dir.path()).expect("首次加锁应成功");

    match InstanceLock::acquire(dir.path()) {
        Err(LockError::AlreadyRunning) => {}
        Err(LockError::Io(e)) => panic!("预期 AlreadyRunning，实际为 IO 错误: {e}"),
        Ok(_) => panic!("同目录不允许第二个实例再次获取单实例锁"),
    }

    drop(lock1);
    let _lock2 = InstanceLock::acquire(dir.path()).expect("释放锁后应允许重新获取");

    let mut cfg = SprobeConfig::default();
    cfg.storage.wal.dir = dir.path().to_string_lossy().to_string();
    cfg.output.push.enabled = true;
    cfg.output.push.token_file = dir
        .path()
        .join("missing_token")
        .to_string_lossy()
        .to_string();

    if std::env::var("SPROBE_TOKEN").is_err() {
        let err = check_runtime_prerequisites(&cfg).expect_err("缺少 token_file 时应报错");
        assert_eq!(err.0, EXIT_PREREQUISITE_FAILED);
    }

    // 校验 ops/sprobe.toml 生产模板可严格通过配置加载与校验
    let ops_cfg = SprobeConfig::load_from_file("ops/sprobe.toml")
        .expect("ops/sprobe.toml 应当能通过 SprobeConfig 加载与校验");
    assert_eq!(ops_cfg.collect.fast_interval_seconds, 10);
    assert_eq!(ops_cfg.processes.top_n, 20);
    assert_eq!(ops_cfg.storage.wal.max_bytes, 100663296);
    assert_eq!(ops_cfg.storage.wal.fsync, "batch");
    assert_eq!(ops_cfg.output.push.batch_max_snapshots, 6);
    assert_eq!(ops_cfg.output.push.heartbeat_interval_seconds, 30);
    assert_eq!(ops_cfg.output.prometheus.listen, "127.0.0.1:9101");
}
