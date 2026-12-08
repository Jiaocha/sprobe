use serde_json::json;
use sprobe::snapshot::Snapshot;
use std::fs;
use std::path::Path;

fn load_contract_schema() -> serde_json::Value {
    let schema_path =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("contract/sprobe_contract_v1_0.schema.json");
    let content = fs::read_to_string(&schema_path)
        .unwrap_or_else(|e| panic!("无法读取契约文件 {:?}: {}", schema_path, e));
    serde_json::from_str(&content).unwrap_or_else(|e| panic!("契约文件不是合法 JSON: {}", e))
}

fn get_subschema_validator(
    root_schema: &serde_json::Value,
    def_name: &str,
) -> jsonschema::Validator {
    let mut schema = root_schema.clone();
    if let Some(obj) = schema.as_object_mut() {
        obj.insert(
            "$ref".to_string(),
            serde_json::Value::String(format!("#/$defs/{}", def_name)),
        );
    }
    jsonschema::validator_for(&schema)
        .unwrap_or_else(|e| panic!("编译定义 #/$defs/{} 失败: {}", def_name, e))
}

#[test]
fn test_schema_compiles_successfully() {
    let schema_json = load_contract_schema();
    let _ = jsonschema::validator_for(&schema_json).expect("根契约 Schema 编译失败");
}

#[test]
fn test_golden_snapshot_contract() {
    let root_schema = load_contract_schema();
    let snapshot_validator = get_subschema_validator(&root_schema, "Snapshot");

    let fixture_path =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/golden_snapshot_v1_0.json");
    let fixture_str = fs::read_to_string(&fixture_path)
        .unwrap_or_else(|e| panic!("无法读取黄金快照文件 {:?}: {}", fixture_path, e));
    let golden_snapshot: serde_json::Value = serde_json::from_str(&fixture_str)
        .unwrap_or_else(|e| panic!("黄金快照不是有效 JSON: {}", e));

    let errors: Vec<String> = snapshot_validator
        .iter_errors(&golden_snapshot)
        .map(|e| e.to_string())
        .collect();
    assert!(
        errors.is_empty(),
        "黄金快照应该校验通过，但出现错误: {:?}",
        errors
    );
}

#[test]
fn test_rust_snapshot_model_roundtrip() {
    let root_schema = load_contract_schema();
    let snapshot_validator = get_subschema_validator(&root_schema, "Snapshot");

    let fixture_path =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/golden_snapshot_v1_0.json");
    let fixture_str = fs::read_to_string(&fixture_path).unwrap();

    // 1. 反序列化为 Rust 结构体 Snapshot
    let snapshot: Snapshot = serde_json::from_str(&fixture_str)
        .unwrap_or_else(|e| panic!("黄金样本反序列化为 Rust Snapshot 模型失败: {}", e));

    // 2. 将结构体重新序列化为 JSON Value
    let serialized =
        serde_json::to_value(&snapshot).unwrap_or_else(|e| panic!("Snapshot 序列化失败: {}", e));

    // 3. 校验重新序列化后的 JSON 依然完全合规
    let errors: Vec<String> = snapshot_validator
        .iter_errors(&serialized)
        .map(|e| e.to_string())
        .collect();
    assert!(
        errors.is_empty(),
        "Rust 模型重新序列化后校验失败: {:?}",
        errors
    );
}

#[test]
fn test_ingest_batch_contract() {
    let root_schema = load_contract_schema();
    let batch_validator = get_subschema_validator(&root_schema, "IngestBatch");

    let fixture_path =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/golden_snapshot_v1_0.json");
    let fixture_str = fs::read_to_string(&fixture_path)
        .unwrap_or_else(|e| panic!("无法读取黄金快照文件 {:?}: {}", fixture_path, e));
    let golden_snapshot: serde_json::Value = serde_json::from_str(&fixture_str).unwrap();

    let valid_batch = json!({
        "schema_version": "1.0",
        "batch_id": "00000000-0000-0000-0000-000000000099",
        "agent_id": "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f",
        "instance_id": "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
        "created_at": "2026-11-21T01:21:00.000Z",
        "sequence_first": 123456,
        "sequence_last": 123456,
        "snapshot_count": 1,
        "snapshots": [golden_snapshot]
    });

    let errors: Vec<String> = batch_validator
        .iter_errors(&valid_batch)
        .map(|e| e.to_string())
        .collect();
    assert!(
        errors.is_empty(),
        "合规 IngestBatch 应该校验通过，但出现错误: {:?}",
        errors
    );

    // 非法批次：snapshot_count 为 0
    let invalid_count_batch = json!({
        "schema_version": "1.0",
        "batch_id": "00000000-0000-0000-0000-000000000099",
        "agent_id": "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f",
        "instance_id": "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
        "created_at": "2026-11-21T01:21:00.000Z",
        "sequence_first": 123456,
        "sequence_last": 123456,
        "snapshot_count": 0,
        "snapshots": []
    });
    assert!(
        !batch_validator.is_valid(&invalid_count_batch),
        "空批次应该校验失败"
    );
}

#[test]
fn test_error_response_contract() {
    let root_schema = load_contract_schema();
    let error_validator = get_subschema_validator(&root_schema, "ErrorResponse");

    let valid_error = json!({
        "error": {
            "code": "validation_failed",
            "message": "快照缺失必需字段",
            "retryable": false,
            "request_id": "req_123456",
            "server_time": "2026-11-21T05:00:00Z"
        }
    });

    let errors: Vec<String> = error_validator
        .iter_errors(&valid_error)
        .map(|e| e.to_string())
        .collect();
    assert!(
        errors.is_empty(),
        "合法 ErrorResponse 应该校验通过，但出现错误: {:?}",
        errors
    );

    // 非法错误体：code 不在枚举中
    let invalid_code = json!({
        "error": {
            "code": "invalid_code_not_in_enum",
            "message": "未知错误",
            "retryable": false,
            "request_id": "req_123456",
            "server_time": "2026-11-21T05:00:00Z"
        }
    });
    assert!(
        !error_validator.is_valid(&invalid_code),
        "非法 code 应该校验失败"
    );
}

#[test]
fn test_heartbeat_contract() {
    let root_schema = load_contract_schema();
    let heartbeat_validator = get_subschema_validator(&root_schema, "HeartbeatRequest");

    let valid_heartbeat = json!({
        "schema_version": "1.0",
        "agent_id": "00000000-0000-0000-0000-000000000001",
        "instance_id": "00000000-0000-0000-0000-000000000002",
        "sent_at": "2026-11-21T05:00:00Z",
        "uptime_seconds": 3600.5,
        "ready": true,
        "warmup": false,
        "health_status": "ok",
        "health_status_code": 0,
        "last_sequence": 42,
        "wal_snapshots": 0
    });

    let errors: Vec<String> = heartbeat_validator
        .iter_errors(&valid_heartbeat)
        .map(|e| e.to_string())
        .collect();
    assert!(
        errors.is_empty(),
        "合法 HeartbeatRequest 应该校验通过，但出现错误: {:?}",
        errors
    );
}

#[test]
fn test_ingest_success_response_contract() {
    let root_schema = load_contract_schema();
    let resp_validator = get_subschema_validator(&root_schema, "IngestSuccessResponse");

    let valid_resp = json!({
        "schema_version": "1.0",
        "status": "accepted",
        "batch_id": "00000000-0000-0000-0000-000000000003",
        "accepted": 6,
        "duplicates": 0,
        "rejected": [],
        "server_time": "2026-11-21T05:00:00Z"
    });

    let errors: Vec<String> = resp_validator
        .iter_errors(&valid_resp)
        .map(|e| e.to_string())
        .collect();
    assert!(
        errors.is_empty(),
        "合法 IngestSuccessResponse 应该校验通过，但出现错误: {:?}",
        errors
    );
}

// ── A-02 / A-03 口径回归：缺失语义、空数组、载荷必填 ──

fn load_golden() -> serde_json::Value {
    let fixture_path =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/golden_snapshot_v1_0.json");
    let fixture_str = fs::read_to_string(&fixture_path)
        .unwrap_or_else(|e| panic!("无法读取黄金快照文件 {:?}: {}", fixture_path, e));
    serde_json::from_str(&fixture_str).unwrap_or_else(|e| panic!("黄金快照不是有效 JSON: {}", e))
}

fn snapshot_errors(root_schema: &serde_json::Value, snapshot: &serde_json::Value) -> Vec<String> {
    let validator = get_subschema_validator(root_schema, "Snapshot");
    validator
        .iter_errors(snapshot)
        .map(|e| e.to_string())
        .collect()
}

/// 依据 docs/backend/rust_v1_3.md:2238，`collection.unsupported_reasons` 只在存在不支持项时出现。
#[test]
fn test_collection_unsupported_reasons_optional() {
    let root_schema = load_contract_schema();
    let mut snapshot = load_golden();
    snapshot["collection"]
        .as_object_mut()
        .expect("collection 应为对象")
        .remove("unsupported_reasons");

    let errors = snapshot_errors(&root_schema, &snapshot);
    assert!(
        errors.is_empty(),
        "缺少 collection.unsupported_reasons 时应当合法，但出现错误: {:?}",
        errors
    );
}

/// 依据 docs/frontend/sprobe_v1_2.md:471，空 cores 数组是合法形态（不能用缺键表达）。
#[test]
fn test_empty_cpu_cores_is_valid() {
    let root_schema = load_contract_schema();
    let mut snapshot = load_golden();
    snapshot["cpu"]["cores"] = json!([]);

    let errors = snapshot_errors(&root_schema, &snapshot);
    assert!(
        errors.is_empty(),
        "空 cpu.cores 应当合法，但出现错误: {:?}",
        errors
    );
}

/// Agent 模型必须把空 cores 序列化成 `[]`（曾因 skip_serializing_if 直接丢键）。
#[test]
fn test_rust_model_serializes_empty_cores() {
    let mut snapshot_value = load_golden();
    snapshot_value["cpu"]["cores"] = json!([]);

    let snapshot: Snapshot =
        serde_json::from_value(snapshot_value).expect("空 cores 应能被 Rust 模型反序列化");
    let serialized = serde_json::to_value(&snapshot).expect("快照应能序列化");

    let cores = serialized["cpu"]
        .get("cores")
        .unwrap_or_else(|| panic!("序列化结果缺少 cpu.cores: {}", serialized["cpu"]));
    assert!(cores.is_array(), "cpu.cores 应为数组，实际为 {:?}", cores);
    assert_eq!(
        cores.as_array().map(|a| a.len()),
        Some(0),
        "空 cores 应序列化为 []，实际为 {:?}",
        cores
    );
}

/// 载荷约束回归：memory 段此前只校验 SectionMeta，缺必填字段也能通过。
#[test]
fn test_memory_payload_required_is_enforced() {
    let root_schema = load_contract_schema();
    let mut snapshot = load_golden();
    snapshot["memory"]
        .as_object_mut()
        .expect("memory 应为对象")
        .remove("usage_ratio");

    let errors = snapshot_errors(&root_schema, &snapshot);
    assert!(
        !errors.is_empty(),
        "缺少 memory.usage_ratio 时应校验失败（载荷约束缺失即为 P0 回归）"
    );
}

/// 载荷约束回归：cpu.total 缺 iowait_ratio 必须被拒，防止简写/截断结构蒙混过关。
#[test]
fn test_cpu_total_payload_required_is_enforced() {
    let root_schema = load_contract_schema();
    let mut snapshot = load_golden();
    snapshot["cpu"]["total"]
        .as_object_mut()
        .expect("cpu.total 应为对象")
        .remove("iowait_ratio");

    let errors = snapshot_errors(&root_schema, &snapshot);
    assert!(
        !errors.is_empty(),
        "缺少 cpu.total.iowait_ratio 时应校验失败"
    );
}

/// 载荷约束回归：network.interfaces[].receive_errors_total 是正式字段，缺键必须被拒。
#[test]
fn test_network_interface_errors_total_required() {
    let root_schema = load_contract_schema();
    let mut snapshot = load_golden();
    let interfaces = snapshot["network"]["interfaces"]
        .as_array_mut()
        .expect("network.interfaces 应为数组");
    assert!(!interfaces.is_empty(), "黄金快照应至少包含一个网络接口");
    interfaces[0]
        .as_object_mut()
        .expect("网络接口应为对象")
        .remove("receive_errors_total");

    let errors = snapshot_errors(&root_schema, &snapshot);
    assert!(
        !errors.is_empty(),
        "缺少 network.interfaces[].receive_errors_total 时应校验失败"
    );
}

#[test]
fn test_host_collector_snapshot_passes_contract() {
    use sprobe::collectors::HostCollector;
    use sprobe::collectors::network::CycleTrafficManager;
    use sprobe::config::SprobeConfig;
    use sprobe::health::HealthEngine;
    use uuid::Uuid;

    let root_schema = load_contract_schema();
    let cfg = SprobeConfig::default();
    let mut collector = HostCollector::new();
    collector.warmup(&cfg);
    std::thread::sleep(std::time::Duration::from_millis(80));
    let mut health = HealthEngine::new(cfg.health.clone());
    let mut traffic = CycleTrafficManager::new(1);

    let snap = collector
        .collect_snapshot(
            1,
            false,
            Uuid::new_v4(),
            Uuid::new_v4(),
            &cfg,
            &mut health,
            &mut traffic,
            None,
            0,
            false,
        )
        .expect("HostCollector 采集快照失败");

    let snap_val = serde_json::to_value(&snap).unwrap();
    let errors = snapshot_errors(&root_schema, &snap_val);
    assert!(
        errors.is_empty(),
        "真实采集快照未通过契约校验: {:?}",
        errors
    );
}
