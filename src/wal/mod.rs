use crate::snapshot::Snapshot;
use crc32fast::Hasher;
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};
use thiserror::Error;
use uuid::Uuid;

const WAL_MAGIC: [u8; 4] = *b"SPW1";
const WAL_VERSION: u16 = 1;
const DEFAULT_SEGMENT_MAX_BYTES: u64 = 8 * 1024 * 1024; // 8 MiB

#[derive(Debug, Error)]
pub enum WalError {
    #[error("I/O 错误: {0}")]
    Io(#[from] std::io::Error),
    #[error("JSON 序列化/反序列化错误: {0}")]
    Json(#[from] serde_json::Error),
    #[error("WAL 记录魔数不匹配: 期望 SPW1")]
    InvalidMagic,
    #[error("WAL 记录 IEEE CRC32 校验失败")]
    CrcMismatch,
    #[error("WAL 分段文件损坏")]
    CorruptedSegment,
}

struct SegmentMeta {
    id: u64,
    path: PathBuf,
    len: u64,
    modified: Option<SystemTime>,
}

fn parse_segment_name(name: &str) -> Option<u64> {
    if name.starts_with("segment_") && name.ends_with(".wal") && name.len() >= 12 {
        name[8..name.len() - 4].parse::<u64>().ok()
    } else {
        None
    }
}

pub struct WalManager {
    dir: PathBuf,
    max_bytes: usize,
    max_age_seconds: u64,
    fsync_mode: String,
    current_segment_id: u64,
    current_file: Option<File>,
    current_file_bytes: u64,
    acked_sequence: u64,
    pending_sequences: BTreeSet<u64>,
    segment_max_seq: BTreeMap<u64, u64>,
    total_bytes: u64,
}

impl WalManager {
    pub fn open<P: AsRef<Path>>(
        dir: P,
        max_bytes: usize,
        fsync_mode: &str,
    ) -> Result<Self, WalError> {
        Self::open_with_max_age(dir, max_bytes, 3600, fsync_mode)
    }

    pub fn open_with_max_age<P: AsRef<Path>>(
        dir: P,
        max_bytes: usize,
        max_age_seconds: u64,
        fsync_mode: &str,
    ) -> Result<Self, WalError> {
        let dir_buf = dir.as_ref().to_path_buf();
        fs::create_dir_all(&dir_buf)?;

        // 读取持久化的 acked_sequence 水位
        let ack_file = dir_buf.join("acked_sequence");
        let acked_sequence = if ack_file.exists() {
            fs::read_to_string(&ack_file)
                .ok()
                .and_then(|s| s.trim().parse::<u64>().ok())
                .unwrap_or(0)
        } else {
            0
        };

        let mut mgr = Self {
            dir: dir_buf,
            max_bytes,
            max_age_seconds,
            fsync_mode: fsync_mode.to_string(),
            current_segment_id: 1,
            current_file: None,
            current_file_bytes: 0,
            acked_sequence,
            pending_sequences: BTreeSet::new(),
            segment_max_seq: BTreeMap::new(),
            total_bytes: 0,
        };

        mgr.init_current_segment()?;
        mgr.rebuild_index()?;
        Ok(mgr)
    }

    fn segment_path(&self, id: u64) -> PathBuf {
        self.dir.join(format!("segment_{id:08}.wal"))
    }

    fn list_segments(&self) -> Result<Vec<SegmentMeta>, WalError> {
        let mut segments = Vec::new();
        for entry in fs::read_dir(&self.dir)? {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().to_string();
            if let Some(id) = parse_segment_name(&name) {
                let meta = entry.metadata()?;
                segments.push(SegmentMeta {
                    id,
                    path: entry.path(),
                    len: meta.len(),
                    modified: meta.modified().ok(),
                });
            }
        }
        segments.sort_by_key(|s| s.id);
        Ok(segments)
    }

    fn init_current_segment(&mut self) -> Result<(), WalError> {
        let mut max_id = 1;
        for seg in self.list_segments()? {
            if seg.id > max_id {
                max_id = seg.id;
            }
        }
        self.current_segment_id = max_id;
        self.open_current_segment()?;
        Ok(())
    }

    fn open_current_segment(&mut self) -> Result<(), WalError> {
        let path = self.segment_path(self.current_segment_id);
        let file = OpenOptions::new()
            .create(true)
            .append(true)
            .read(true)
            .open(&path)?;
        self.current_file_bytes = file.metadata()?.len();
        self.current_file = Some(file);
        Ok(())
    }

    fn read_segment_records(path: &Path) -> Result<(Vec<Snapshot>, bool), WalError> {
        let mut file = File::open(path)?;
        let total_len = file.metadata()?.len();
        let mut offset = 0u64;
        let mut records = Vec::new();
        let mut had_corruption = false;

        while offset + 14 <= total_len {
            file.seek(SeekFrom::Start(offset))?;
            let mut header = [0u8; 14];
            if file.read_exact(&mut header).is_err() {
                had_corruption = true;
                break;
            }
            if header[0..4] != WAL_MAGIC {
                had_corruption = true;
                break;
            }
            let _ver = u16::from_le_bytes([header[4], header[5]]);
            let len = u32::from_le_bytes([header[6], header[7], header[8], header[9]]) as usize;
            let expected_crc = u32::from_le_bytes([header[10], header[11], header[12], header[13]]);

            if offset + 14 + len as u64 > total_len {
                had_corruption = true;
                break;
            }

            let mut payload = vec![0u8; len];
            if file.read_exact(&mut payload).is_err() {
                had_corruption = true;
                break;
            }

            let mut hasher = Hasher::new();
            hasher.update(&payload);
            if hasher.finalize() != expected_crc {
                had_corruption = true;
                break;
            }

            match serde_json::from_slice::<Snapshot>(&payload) {
                Ok(snap) => records.push(snap),
                Err(_) => {
                    had_corruption = true;
                    break;
                }
            }

            offset += 14 + len as u64;
        }

        if offset < total_len {
            had_corruption = true;
        }

        Ok((records, had_corruption))
    }

    fn rebuild_index(&mut self) -> Result<(), WalError> {
        self.pending_sequences.clear();
        self.segment_max_seq.clear();
        let mut bytes_sum = 0u64;

        for seg in self.list_segments()? {
            bytes_sum = bytes_sum.saturating_add(seg.len);
            if seg.len == 0 {
                continue;
            }
            if let Ok((records, _)) = Self::read_segment_records(&seg.path) {
                let mut seg_max = 0u64;
                for snap in records {
                    seg_max = seg_max.max(snap.sequence);
                    if snap.sequence > self.acked_sequence {
                        self.pending_sequences.insert(snap.sequence);
                    }
                }
                if seg_max > 0 {
                    self.segment_max_seq.insert(seg.id, seg_max);
                }
            }
        }
        self.total_bytes = bytes_sum;
        Ok(())
    }

    pub fn append_snapshot(&mut self, snapshot: &Snapshot) -> Result<(), WalError> {
        // 如果当前段达到上限，滚动至新段
        if self.current_file_bytes >= DEFAULT_SEGMENT_MAX_BYTES {
            self.current_segment_id += 1;
            self.open_current_segment()?;
        }

        let payload = serde_json::to_vec(snapshot)?;
        let len = payload.len() as u32;

        let mut hasher = Hasher::new();
        hasher.update(&payload);
        let crc = hasher.finalize();

        let mut record = Vec::with_capacity(4 + 2 + 4 + 4 + payload.len());
        record.extend_from_slice(&WAL_MAGIC);
        record.extend_from_slice(&WAL_VERSION.to_le_bytes());
        record.extend_from_slice(&len.to_le_bytes());
        record.extend_from_slice(&crc.to_le_bytes());
        record.extend_from_slice(&payload);

        let file = self.current_file.as_mut().ok_or_else(|| {
            WalError::Io(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                "WAL 文件未打开",
            ))
        })?;

        file.write_all(&record)?;
        self.current_file_bytes += record.len() as u64;
        self.total_bytes = self.total_bytes.saturating_add(record.len() as u64);

        if snapshot.sequence > self.acked_sequence {
            self.pending_sequences.insert(snapshot.sequence);
        }
        let seg_max = self
            .segment_max_seq
            .entry(self.current_segment_id)
            .or_insert(0);
        *seg_max = (*seg_max).max(snapshot.sequence);

        if self.fsync_mode == "always" {
            file.sync_data()?;
        }

        self.enforce_quota()?;
        Ok(())
    }

    pub fn sync(&mut self) -> Result<(), WalError> {
        if self.fsync_mode == "never" {
            return Ok(());
        }
        if let Some(ref mut file) = self.current_file {
            file.sync_data()?;
        }
        Ok(())
    }

    pub fn update_ack_watermark(&mut self, sequence: u64) -> Result<(), WalError> {
        if sequence > self.acked_sequence {
            self.acked_sequence = sequence;
            let remaining = self.pending_sequences.split_off(&(sequence + 1));
            self.pending_sequences = remaining;

            // 原子写入 acked_sequence
            let tmp_file = self.dir.join("acked_sequence.tmp");
            let ack_file = self.dir.join("acked_sequence");
            fs::write(&tmp_file, sequence.to_string())?;
            let _ = fs::rename(&tmp_file, &ack_file);

            if self.fsync_mode == "batch" {
                let _ = self.sync();
            }

            // 清理全部已确认的历史段
            let mut to_remove = Vec::new();
            for (&seg_id, &max_seq) in &self.segment_max_seq {
                if seg_id < self.current_segment_id && max_seq <= self.acked_sequence {
                    to_remove.push(seg_id);
                }
            }
            for seg_id in to_remove {
                let path = self.segment_path(seg_id);
                if let Ok(meta) = fs::metadata(&path) {
                    self.total_bytes = self.total_bytes.saturating_sub(meta.len());
                }
                let _ = fs::remove_file(&path);
                self.segment_max_seq.remove(&seg_id);
            }

            // 若当前段已超过 1 MiB 且全部快照已确认，安全轮转并删除旧段，避免磁盘长期膨胀
            if self.pending_sequences.is_empty() && self.current_file_bytes >= 1024 * 1024 {
                let old_id = self.current_segment_id;
                let old_path = self.segment_path(old_id);
                self.current_file.take();
                self.current_segment_id += 1;
                if self.open_current_segment().is_ok() {
                    if let Ok(meta) = fs::metadata(&old_path) {
                        self.total_bytes = self.total_bytes.saturating_sub(meta.len());
                    }
                    let _ = fs::remove_file(old_path);
                    self.segment_max_seq.remove(&old_id);
                }
            }
        }
        Ok(())
    }

    pub fn acked_sequence(&self) -> u64 {
        self.acked_sequence
    }

    pub fn pending_count(&self) -> u64 {
        self.pending_sequences.len() as u64
    }

    pub fn total_bytes(&self) -> u64 {
        self.total_bytes
    }

    /// 隔离永久失败的 4xx 载荷到 `rejected/`
    pub fn quarantine_rejected_batch(&self, batch_id: Uuid, payload_json: &[u8]) {
        let rej_dir = self.dir.join("rejected");
        if fs::create_dir_all(&rej_dir).is_ok() {
            let path = rej_dir.join(format!("batch_{batch_id}.json"));
            let _ = fs::write(path, payload_json);
        }
    }

    pub fn recover_snapshots(&self) -> Result<Vec<Snapshot>, WalError> {
        let mut snapshots = Vec::new();
        for seg in self.list_segments()? {
            let (records, _) = Self::read_segment_records(&seg.path)?;
            for snap in records {
                if snap.sequence > self.acked_sequence {
                    snapshots.push(snap);
                }
            }
        }
        snapshots.sort_by_key(|s| s.sequence);
        snapshots.dedup_by_key(|s| s.sequence);
        Ok(snapshots)
    }

    /// 恢复未确认快照，并将发现 CRC/魔数损坏的段移入 `quarantine/` 目录隔离
    pub fn recover_and_quarantine(&mut self) -> Result<(Vec<Snapshot>, usize), WalError> {
        let mut snapshots = Vec::new();
        let mut corrupt_count = 0usize;
        let segments = self.list_segments()?;

        for seg in segments {
            if seg.len == 0 {
                continue;
            }
            match Self::read_segment_records(&seg.path) {
                Ok((records, had_corruption)) => {
                    for snap in records {
                        if snap.sequence > self.acked_sequence {
                            snapshots.push(snap);
                        }
                    }
                    if had_corruption {
                        corrupt_count += 1;
                        self.quarantine_segment(seg.id, &seg.path);
                    }
                }
                Err(_) => {
                    corrupt_count += 1;
                    self.quarantine_segment(seg.id, &seg.path);
                }
            }
        }

        snapshots.sort_by_key(|s| s.sequence);
        snapshots.dedup_by_key(|s| s.sequence);
        self.rebuild_index()?;

        Ok((snapshots, corrupt_count))
    }

    fn quarantine_segment(&mut self, seg_id: u64, path: &Path) {
        let quarantine_dir = self.dir.join("quarantine");
        let _ = fs::create_dir_all(&quarantine_dir);
        let file_name = path
            .file_name()
            .map(|n| format!("{}.corrupt", n.to_string_lossy()))
            .unwrap_or_else(|| format!("segment_{seg_id:08}.wal.corrupt"));
        let dest = quarantine_dir.join(file_name);

        if seg_id == self.current_segment_id {
            self.current_file.take();
            let _ = fs::rename(path, dest);
            self.current_segment_id += 1;
            let _ = self.open_current_segment();
        } else {
            let _ = fs::rename(path, dest);
        }
        self.segment_max_seq.remove(&seg_id);
    }

    fn enforce_quota(&mut self) -> Result<(), WalError> {
        let mut segments = self.list_segments()?;
        let mut total_size: u64 = segments.iter().map(|s| s.len).sum();
        let mut evicted_any = false;

        // 1. 按 max_age_seconds 淘汰过期历史段
        if self.max_age_seconds > 0 {
            let max_age = Duration::from_secs(self.max_age_seconds);
            let now = SystemTime::now();
            let mut retained = Vec::with_capacity(segments.len());
            for seg in segments {
                let expired = seg
                    .modified
                    .and_then(|m| now.duration_since(m).ok())
                    .is_some_and(|age| age > max_age);
                if expired && seg.id < self.current_segment_id {
                    let _ = fs::remove_file(&seg.path);
                    total_size = total_size.saturating_sub(seg.len);
                    self.segment_max_seq.remove(&seg.id);
                    evicted_any = true;
                } else {
                    retained.push(seg);
                }
            }
            segments = retained;
        }

        // 2. 按 max_bytes 淘汰最旧历史段（保留当前活动段）
        while total_size > self.max_bytes as u64 && segments.len() > 1 {
            let oldest = segments.remove(0);
            if oldest.id < self.current_segment_id {
                let _ = fs::remove_file(&oldest.path);
                total_size = total_size.saturating_sub(oldest.len);
                self.segment_max_seq.remove(&oldest.id);
                evicted_any = true;
            }
        }

        self.total_bytes = total_size;
        if evicted_any {
            self.rebuild_index()?;
        }

        Ok(())
    }
}
