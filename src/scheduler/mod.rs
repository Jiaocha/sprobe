use crate::config::CollectConfig;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;
use tracing::{info, warn};

/// 线程安全条件变量通知信号：用于零忙轮询休眠与优雅退出瞬时唤醒
#[derive(Clone, Default)]
pub struct StopSignal {
    inner: Arc<(Mutex<bool>, Condvar)>,
}

impl StopSignal {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn is_stopped(&self) -> bool {
        *self.inner.0.lock().unwrap()
    }

    pub fn trigger(&self) {
        let mut stopped = self.inner.0.lock().unwrap();
        *stopped = true;
        self.inner.1.notify_all();
    }

    /// 休眠至多 `dur`，若触发停机则立刻唤醒返回 `true`
    pub fn wait_or_stop(&self, dur: Duration) -> bool {
        let guard = self.inner.0.lock().unwrap();
        if *guard {
            return true;
        }
        let (after, _) = self.inner.1.wait_timeout(guard, dur).unwrap();
        *after
    }
}

pub struct Scheduler {
    config: CollectConfig,
    is_running: Arc<AtomicBool>,
    fast_in_progress: Arc<AtomicBool>,
    fast_skipped_total: Arc<AtomicU64>,
    stop_signal: StopSignal,
}

impl Scheduler {
    pub fn new(config: CollectConfig) -> Self {
        Self {
            config,
            is_running: Arc::new(AtomicBool::new(false)),
            fast_in_progress: Arc::new(AtomicBool::new(false)),
            fast_skipped_total: Arc::new(AtomicU64::new(0)),
            stop_signal: StopSignal::new(),
        }
    }

    pub fn is_running(&self) -> bool {
        self.is_running.load(Ordering::SeqCst)
    }

    pub fn skipped_count(&self) -> u64 {
        self.fast_skipped_total.load(Ordering::SeqCst)
    }

    pub fn stop(&self) {
        self.is_running.store(false, Ordering::SeqCst);
        self.stop_signal.trigger();
    }

    /// 仅阻塞等待一个间隔；若停止返回 true
    pub fn wait_interval(&self, dur: Duration) -> bool {
        if !self.is_running.load(Ordering::SeqCst) {
            return true;
        }
        self.stop_signal.wait_or_stop(dur) || !self.is_running.load(Ordering::SeqCst)
    }

    /// 执行一轮调度节拍（带防重入保护）
    /// 如果上一轮采集仍未结束，则跳过本次并累加 skipped_total
    pub fn tick_fast<F>(&self, task: F) -> bool
    where
        F: FnOnce(),
    {
        // 尝试获取防重入锁 (CAS: false -> true)
        if self
            .fast_in_progress
            .compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed)
            .is_err()
        {
            let skipped = self.fast_skipped_total.fetch_add(1, Ordering::SeqCst) + 1;
            warn!("Fast 节奏组发生重入冲突，跳过本轮执行 (累计跳过: {skipped})");
            return false;
        }

        // 获得锁，执行采集任务
        task();

        // 任务完成，释放防重入锁
        self.fast_in_progress.store(false, Ordering::Release);
        true
    }

    /// 启动常驻调度循环骨架（非阻塞在独立线程或运行时中启动）
    pub fn run_loop<F>(&self, mut on_tick: F)
    where
        F: FnMut(),
    {
        self.is_running.store(true, Ordering::SeqCst);
        let interval = Duration::from_secs(self.config.fast_interval_seconds);

        info!(
            "调度器已启动，Fast 周期: {}s",
            self.config.fast_interval_seconds
        );

        while self.is_running.load(Ordering::SeqCst) {
            self.tick_fast(&mut on_tick);
            if self.wait_interval(interval) {
                break;
            }
        }

        info!("调度器已优雅退出");
    }
}
