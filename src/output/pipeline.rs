//! 推送组批、指数退避重试、熔断器与 WAL 有序回放管线（D03 / D04 / D05）

use crate::config::PushConfig;
use crate::output::push::{HARD_MAX_BATCH_BYTES, IngestBatch, PushError, PushTransport};
use crate::snapshot::Snapshot;
use crate::wal::WalManager;
use chrono::Utc;
use std::collections::VecDeque;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use uuid::Uuid;

const MEM_QUEUE_CAPACITY: usize = 64;
const CIRCUIT_FAILURE_THRESHOLD: u32 = 5;
const CIRCUIT_OPEN_DURATION: Duration = Duration::from_secs(30);
const MAX_BACKOFF_SECONDS: u64 = 60;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CircuitState {
    Closed,
    Open { reopen_at: Instant },
    HalfOpen,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TickOutcome {
    Idle,
    Buffering {
        queued: usize,
    },
    WaitingBackoff,
    CircuitOpen,
    AuthFailed,
    Sent {
        batch_id: Uuid,
        seq_first: u64,
        seq_last: u64,
        accepted: usize,
        duplicates: usize,
    },
    TransientError {
        status_or_kind: String,
        retry_in_secs: u64,
        circuit_opened: bool,
    },
    ConflictDropped {
        seq_first: u64,
        seq_last: u64,
    },
    PermanentRejected {
        seq_first: u64,
        seq_last: u64,
        status: u16,
    },
}

pub struct PushPipeline {
    agent_id: Uuid,
    instance_id: Uuid,
    batch_max_snapshots: usize,
    batch_max_bytes: usize,
    flush_interval: Duration,
    pending: VecDeque<Snapshot>,
    pending_since: Option<Instant>,
    last_queued_seq: u64,
    has_unloaded_wal: bool,
    in_flight: Option<IngestBatch>,
    retry_attempt: u32,
    next_retry_at: Option<Instant>,
    consecutive_failures: u32,
    circuit: CircuitState,
    auth_failed_latched: bool,
}

impl PushPipeline {
    pub fn new(
        config: &PushConfig,
        agent_id: Uuid,
        instance_id: Uuid,
        recovered_wal: Vec<Snapshot>,
    ) -> Self {
        let mut pending = VecDeque::with_capacity(MEM_QUEUE_CAPACITY);
        let mut last_queued_seq = 0u64;
        let mut has_unloaded_wal = false;

        for snap in recovered_wal {
            if snap.sequence <= last_queued_seq {
                continue;
            }
            if pending.len() < MEM_QUEUE_CAPACITY {
                last_queued_seq = snap.sequence;
                pending.push_back(snap);
            } else {
                has_unloaded_wal = true;
                break;
            }
        }

        let pending_since = (!pending.is_empty()).then(Instant::now);

        Self {
            agent_id,
            instance_id,
            batch_max_snapshots: config.batch_max_snapshots.clamp(1, 100),
            batch_max_bytes: config.batch_max_bytes.clamp(1024, HARD_MAX_BATCH_BYTES),
            flush_interval: Duration::from_secs(config.interval_seconds.max(1)),
            pending,
            pending_since,
            last_queued_seq,
            has_unloaded_wal,
            in_flight: None,
            retry_attempt: 0,
            next_retry_at: None,
            consecutive_failures: 0,
            circuit: CircuitState::Closed,
            auth_failed_latched: false,
        }
    }

    pub fn is_auth_failed(&self) -> bool {
        self.auth_failed_latched
    }

    pub fn reset_auth_latch(&mut self) {
        self.auth_failed_latched = false;
        self.retry_attempt = 0;
        self.next_retry_at = None;
        self.consecutive_failures = 0;
        self.circuit = CircuitState::Closed;
    }

    pub fn consecutive_failures(&self) -> u32 {
        self.consecutive_failures
    }

    pub fn circuit_state(&self) -> CircuitState {
        self.circuit
    }

    pub fn in_memory_pending(&self) -> usize {
        self.pending.len()
            + self
                .in_flight
                .as_ref()
                .map(|b| b.snapshots.len())
                .unwrap_or(0)
    }

    /// 入队新快照；内存队列达到上限时保持已写入的 WAL 顺序等待后续分页回放，避免乱序空洞
    pub fn enqueue(&mut self, snapshot: Snapshot) {
        if snapshot.sequence <= self.last_queued_seq {
            return;
        }
        if !self.has_unloaded_wal && self.pending.len() < MEM_QUEUE_CAPACITY {
            if self.pending.is_empty() {
                self.pending_since = Some(Instant::now());
            }
            self.last_queued_seq = snapshot.sequence;
            self.pending.push_back(snapshot);
        } else {
            // 队列满时依靠磁盘 WAL 兜底，确保严格按 sequence 顺序分页续传
            self.has_unloaded_wal = true;
        }
    }

    /// 告知管线有额外快照写入了 WAL（如内存队列已满时）
    pub fn mark_wal_backlog(&mut self) {
        self.has_unloaded_wal = true;
    }

    /// 每次周期触发：检查熔断/退避 → 从 WAL 补充重放 → 组批推送 → 处理响应与水位推进
    /// 注：严格遵循并发原则——网络 I/O 期间绝不持有 `wal` 锁！
    pub fn tick<T: PushTransport>(
        &mut self,
        transport: &T,
        wal: &Mutex<WalManager>,
        force_flush: bool,
    ) -> TickOutcome {
        self.tick_at(transport, wal, force_flush, Instant::now())
    }

    /// 可注入时间戳的 `tick` 核心实现，便于测试精确验证 1→2→4→8→16→60s 退避与 30s 熔断恢复
    pub fn tick_at<T: PushTransport>(
        &mut self,
        transport: &T,
        wal: &Mutex<WalManager>,
        force_flush: bool,
        now: Instant,
    ) -> TickOutcome {
        if self.auth_failed_latched {
            return TickOutcome::AuthFailed;
        }

        // 1. 检查熔断器状态
        if let CircuitState::Open { reopen_at } = self.circuit {
            if now < reopen_at {
                return TickOutcome::CircuitOpen;
            }
            self.circuit = CircuitState::HalfOpen;
        }

        // 2. 若需重试，检查退避计时器
        if let Some(retry_at) = self.next_retry_at
            && now < retry_at
            && self.circuit != CircuitState::HalfOpen
        {
            return TickOutcome::WaitingBackoff;
        }

        // 3. 如内存待发不足一批且 WAL 中仍有未读积压，短锁读取后立即释放
        if self.has_unloaded_wal
            && self.pending.len() < self.batch_max_snapshots
            && let Ok(guard) = wal.lock()
        {
            self.refill_from_wal(&guard);
        }

        // 4. 若无在途重传批次，判断是否满足组批刷新条件（条数 / 字节 / flush 时间 / 强制刷新）
        if self.in_flight.is_none() {
            if self.pending.is_empty() {
                return TickOutcome::Idle;
            }

            let age_reached = self
                .pending_since
                .is_some_and(|t| now.duration_since(t) >= self.flush_interval);
            let count_reached = self.pending.len() >= self.batch_max_snapshots;
            let replay_backlog = self.has_unloaded_wal;

            let mut ready_by_bytes = false;
            let mut accum_bytes = 256usize;
            for snap in &self.pending {
                let est = serde_json::to_vec(snap).map(|v| v.len()).unwrap_or(2048);
                accum_bytes = accum_bytes.saturating_add(est);
                if accum_bytes >= self.batch_max_bytes {
                    ready_by_bytes = true;
                    break;
                }
            }

            if !(force_flush || age_reached || count_reached || ready_by_bytes || replay_backlog) {
                return TickOutcome::Buffering {
                    queued: self.pending.len(),
                };
            }

            if let Some(batch) = self.pop_next_batch() {
                self.in_flight = Some(batch);
            } else {
                return TickOutcome::Idle;
            }
        }

        // 5. 发送当前在途批次（重试严格复用同一个 batch_id，且无任何锁持有）
        let batch = match self.in_flight.clone() {
            Some(b) => b,
            None => return TickOutcome::Idle,
        };

        match transport.send_batch(&batch) {
            Ok(resp) => {
                self.consecutive_failures = 0;
                self.retry_attempt = 0;
                self.next_retry_at = None;
                self.circuit = CircuitState::Closed;
                self.auth_failed_latched = false;
                self.in_flight = None;

                if (resp.status == "accepted" || resp.status == "ok")
                    && let Ok(mut guard) = wal.lock()
                {
                    let _ = guard.update_ack_watermark(batch.sequence_last);
                }
                self.pending_since = (!self.pending.is_empty()).then_some(now);
                TickOutcome::Sent {
                    batch_id: batch.batch_id,
                    seq_first: batch.sequence_first,
                    seq_last: batch.sequence_last,
                    accepted: resp.accepted,
                    duplicates: resp.duplicates,
                }
            }
            Err(PushError::ServerError {
                status,
                body: _,
                retry_after_seconds,
            }) => {
                let code = status.as_u16();
                match code {
                    // 401/403 立即锁存认证失败并停止继续重试
                    401 | 403 => {
                        self.auth_failed_latched = true;
                        self.in_flight = None;
                        self.requeue_front(batch.snapshots);
                        TickOutcome::AuthFailed
                    }
                    // 409 Conflict: 幂等冲突不重试，记录错误并跳过该批
                    409 => {
                        if let Ok(mut guard) = wal.lock() {
                            let _ = guard.update_ack_watermark(batch.sequence_last);
                        }
                        self.in_flight = None;
                        self.pending_since = (!self.pending.is_empty()).then_some(now);
                        TickOutcome::ConflictDropped {
                            seq_first: batch.sequence_first,
                            seq_last: batch.sequence_last,
                        }
                    }
                    // 413 Payload Too Large: 多条时拆分减半重发；单条超限则隔离
                    413 if batch.snapshots.len() > 1 => {
                        let mut snaps = batch.snapshots;
                        let mid = snaps.len() / 2;
                        let second_half = snaps.split_off(mid);
                        self.requeue_front(second_half);
                        self.in_flight =
                            Some(Self::build_batch(self.agent_id, self.instance_id, snaps));
                        self.handle_transient_failure(now, "413_split".to_string(), Some(1))
                    }
                    // 408 / 425 / 429 / 5xx: 指数退避 + 熔断计数
                    408 | 425 | 429 | 500..=599 => self.handle_transient_failure(
                        now,
                        format!("HTTP {code}"),
                        retry_after_seconds,
                    ),
                    // 其他永久 4xx：隔离落盘 rejected/ 并推进水位，防止坏消息永久阻塞队列
                    _ => {
                        if let Ok(mut guard) = wal.lock() {
                            if let Ok(json_bytes) = serde_json::to_vec(&batch) {
                                guard.quarantine_rejected_batch(batch.batch_id, &json_bytes);
                            }
                            let _ = guard.update_ack_watermark(batch.sequence_last);
                        }
                        self.in_flight = None;
                        self.pending_since = (!self.pending.is_empty()).then_some(now);
                        TickOutcome::PermanentRejected {
                            seq_first: batch.sequence_first,
                            seq_last: batch.sequence_last,
                            status: code,
                        }
                    }
                }
            }
            Err(PushError::BatchTooLarge(_)) => {
                if batch.snapshots.len() > 1 {
                    let mut snaps = batch.snapshots;
                    let mid = snaps.len() / 2;
                    let second_half = snaps.split_off(mid);
                    self.requeue_front(second_half);
                    self.in_flight =
                        Some(Self::build_batch(self.agent_id, self.instance_id, snaps));
                    self.handle_transient_failure(now, "4mb_split".to_string(), Some(1))
                } else {
                    if let Ok(mut guard) = wal.lock() {
                        if let Ok(json_bytes) = serde_json::to_vec(&batch) {
                            guard.quarantine_rejected_batch(batch.batch_id, &json_bytes);
                        }
                        let _ = guard.update_ack_watermark(batch.sequence_last);
                    }
                    self.in_flight = None;
                    TickOutcome::PermanentRejected {
                        seq_first: batch.sequence_first,
                        seq_last: batch.sequence_last,
                        status: 413,
                    }
                }
            }
            Err(e) => self.handle_transient_failure(now, e.to_string(), None),
        }
    }

    fn handle_transient_failure(
        &mut self,
        now: Instant,
        reason: String,
        retry_after_seconds: Option<u64>,
    ) -> TickOutcome {
        self.consecutive_failures += 1;

        if self.circuit == CircuitState::HalfOpen
            || self.consecutive_failures >= CIRCUIT_FAILURE_THRESHOLD
        {
            self.circuit = CircuitState::Open {
                reopen_at: now + CIRCUIT_OPEN_DURATION,
            };
            self.next_retry_at = Some(now + CIRCUIT_OPEN_DURATION);
            return TickOutcome::TransientError {
                status_or_kind: reason,
                retry_in_secs: CIRCUIT_OPEN_DURATION.as_secs(),
                circuit_opened: true,
            };
        }

        let exp_secs = (1u64 << self.retry_attempt.min(6)).min(MAX_BACKOFF_SECONDS);
        let delay_secs = retry_after_seconds
            .map(|r| r.max(exp_secs).min(300))
            .unwrap_or(exp_secs);
        self.retry_attempt = self.retry_attempt.saturating_add(1);
        self.next_retry_at = Some(now + Duration::from_secs(delay_secs));

        TickOutcome::TransientError {
            status_or_kind: reason,
            retry_in_secs: delay_secs,
            circuit_opened: false,
        }
    }

    fn refill_from_wal(&mut self, wal: &WalManager) {
        if let Ok(recovered) = wal.recover_snapshots() {
            let mut appended = false;
            let mut still_remaining = false;
            for snap in recovered {
                if snap.sequence <= self.last_queued_seq {
                    continue;
                }
                if self.pending.len() < MEM_QUEUE_CAPACITY {
                    self.last_queued_seq = snap.sequence;
                    self.pending.push_back(snap);
                    appended = true;
                } else {
                    still_remaining = true;
                    break;
                }
            }
            self.has_unloaded_wal = still_remaining;
            if appended && self.pending_since.is_none() {
                self.pending_since = Some(Instant::now());
            }
        }
    }

    fn pop_next_batch(&mut self) -> Option<IngestBatch> {
        if self.pending.is_empty() {
            return None;
        }

        let mut selected = Vec::new();
        let mut approx_bytes = 256usize; // batch envelope overhead

        while selected.len() < self.batch_max_snapshots {
            let Some(front) = self.pending.front() else {
                break;
            };
            let item_bytes = serde_json::to_vec(front).map(|v| v.len()).unwrap_or(2048);
            if !selected.is_empty()
                && approx_bytes.saturating_add(item_bytes) > self.batch_max_bytes
            {
                break;
            }
            if !selected.is_empty()
                && approx_bytes.saturating_add(item_bytes) > HARD_MAX_BATCH_BYTES
            {
                break;
            }
            approx_bytes = approx_bytes.saturating_add(item_bytes);
            if let Some(snap) = self.pending.pop_front() {
                selected.push(snap);
            }
        }

        if selected.is_empty() {
            return None;
        }
        Some(Self::build_batch(self.agent_id, self.instance_id, selected))
    }

    fn build_batch(agent_id: Uuid, instance_id: Uuid, snapshots: Vec<Snapshot>) -> IngestBatch {
        let first = snapshots.first().map(|s| s.sequence).unwrap_or(0);
        let last = snapshots.last().map(|s| s.sequence).unwrap_or(0);
        let count = snapshots.len();
        IngestBatch {
            schema_version: "1.0".to_string(),
            batch_id: Uuid::new_v4(),
            agent_id,
            instance_id,
            created_at: Utc::now(),
            sequence_first: first,
            sequence_last: last,
            snapshot_count: count,
            snapshots,
        }
    }

    fn requeue_front(&mut self, mut snaps: Vec<Snapshot>) {
        while let Some(s) = snaps.pop() {
            self.pending.push_front(s);
        }
        self.pending_since = (!self.pending.is_empty()).then(Instant::now);
    }
}
