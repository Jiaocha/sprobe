use sprobe::snapshot::Snapshot;
use sprobe::wal::WalManager;
use tempfile::tempdir;

#[test]
fn test_wal_write_and_recover() {
    let dir = tempdir().expect("创建临时目录失败");
    let wal_dir = dir.path().join("wal");

    let fixture_str = include_str!("fixtures/golden_snapshot_v1_0.json");
    let mut snap1: Snapshot = serde_json::from_str(fixture_str).unwrap();
    snap1.sequence = 1;

    let mut snap2 = snap1.clone();
    snap2.sequence = 2;

    let mut snap3 = snap1.clone();
    snap3.sequence = 3;

    // 1. 写入 3 个快照
    {
        let mut wal = WalManager::open(&wal_dir, 10 * 1024 * 1024, "always").unwrap();
        wal.append_snapshot(&snap1).unwrap();
        wal.append_snapshot(&snap2).unwrap();
        wal.append_snapshot(&snap3).unwrap();
    }

    // 2. 模拟重启恢复
    {
        let wal = WalManager::open(&wal_dir, 10 * 1024 * 1024, "always").unwrap();
        let recovered = wal.recover_snapshots().unwrap();
        assert_eq!(recovered.len(), 3);
        assert_eq!(recovered[0].sequence, 1);
        assert_eq!(recovered[1].sequence, 2);
        assert_eq!(recovered[2].sequence, 3);
    }

    // 3. 推进 Ack 水位至 seq=2
    {
        let mut wal = WalManager::open(&wal_dir, 10 * 1024 * 1024, "always").unwrap();
        assert_eq!(wal.pending_count(), 3);
        wal.update_ack_watermark(2).unwrap();
        assert_eq!(wal.pending_count(), 1);
        // 再次恢复，seq <= 2 应该被过滤掉，只剩 seq=3
        let recovered = wal.recover_snapshots().unwrap();
        assert_eq!(recovered.len(), 1);
        assert_eq!(recovered[0].sequence, 3);
    }
}

#[test]
fn test_wal_pending_count_corrupt_quarantine_and_crc_label() {
    use sprobe::wal::WalError;

    assert!(WalError::CrcMismatch.to_string().contains("IEEE CRC32"));

    let dir = tempdir().expect("创建临时目录失败");
    let wal_dir = dir.path().join("wal");

    let fixture_str = include_str!("fixtures/golden_snapshot_v1_0.json");
    let mut snap1: Snapshot = serde_json::from_str(fixture_str).unwrap();
    snap1.sequence = 10;
    let mut snap2 = snap1.clone();
    snap2.sequence = 11;

    {
        let mut wal = WalManager::open(&wal_dir, 10 * 1024 * 1024, "always").unwrap();
        wal.append_snapshot(&snap1).unwrap();
        assert_eq!(wal.pending_count(), 1);
    }

    // 破坏当前 segment 末尾字节模拟断电半写/CRC 损坏
    let seg_path = wal_dir.join("segment_00000001.wal");
    {
        use std::io::Write;
        let mut f = std::fs::OpenOptions::new()
            .append(true)
            .open(&seg_path)
            .unwrap();
        f.write_all(b"CORRUPT_TAIL_BYTES").unwrap();
    }

    {
        let mut wal = WalManager::open(&wal_dir, 10 * 1024 * 1024, "always").unwrap();
        let (recovered, corrupt_count) = wal.recover_and_quarantine().unwrap();
        assert_eq!(corrupt_count, 1);
        assert_eq!(recovered.len(), 1);
        assert_eq!(recovered[0].sequence, 10);
        assert!(
            wal_dir
                .join("quarantine/segment_00000001.wal.corrupt")
                .exists(),
            "损坏段应被移入 quarantine 目录隔离"
        );
        // 隔离后新段仍可正常写入
        wal.append_snapshot(&snap2).unwrap();
        assert_eq!(wal.pending_count(), 1);
    }
}
