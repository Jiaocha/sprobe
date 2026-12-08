//! 系统负载 (LoadSection) 跨平台真实采集
//!
//! - Linux: `/proc/loadavg` 与 `/proc/stat` (`procs_running` / `procs_blocked`)
//! - Windows: PDH `\System\Processor Queue Length` 队列长度与 EWMA 合成负载 (tau=60/300/900s)

use crate::config::LoadConfig;
use crate::snapshot::{LoadSection, Quality, SectionMeta, SectionStatus};
use chrono::Utc;
#[cfg(windows)]
use std::time::Instant;

/// 解析 `/proc/loadavg` (`1m 5m 15m running/total last_pid`)
pub fn parse_proc_loadavg(content: &str) -> Result<(f64, f64, f64, u32), String> {
    let parts: Vec<&str> = content.split_whitespace().collect();
    if parts.len() < 3 {
        return Err("无效的 /proc/loadavg 格式".to_string());
    }
    let m1 = parts[0]
        .parse::<f64>()
        .map_err(|e| format!("解析 1m load 失败: {e}"))?;
    let m5 = parts[1]
        .parse::<f64>()
        .map_err(|e| format!("解析 5m load 失败: {e}"))?;
    let m15 = parts[2]
        .parse::<f64>()
        .map_err(|e| format!("解析 15m load 失败: {e}"))?;
    let running = parts
        .get(3)
        .and_then(|s| s.split('/').next())
        .and_then(|r| r.parse::<u32>().ok())
        .unwrap_or(0);
    Ok((m1.max(0.0), m5.max(0.0), m15.max(0.0), running))
}

/// 解析 `/proc/stat` 中的 `procs_running` 与 `procs_blocked`
pub fn parse_proc_stat_procs(content: &str) -> (u32, u32) {
    let mut running = 0u32;
    let mut blocked = 0u32;
    for line in content.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("procs_running ") {
            running = rest.trim().parse::<u32>().unwrap_or(0);
        } else if let Some(rest) = trimmed.strip_prefix("procs_blocked ") {
            blocked = rest.trim().parse::<u32>().unwrap_or(0);
        }
    }
    (running, blocked)
}

/// 跨平台 Load 采集器（含 Windows EWMA 状态）
pub struct LoadCollector {
    #[cfg(windows)]
    ewma_1m: f64,
    #[cfg(windows)]
    ewma_5m: f64,
    #[cfg(windows)]
    ewma_15m: f64,
    #[cfg(windows)]
    sample_count: u64,
    #[cfg(windows)]
    last_sample: Option<Instant>,
    #[cfg(windows)]
    pdh_query: Option<WindowsPdhQueueLength>,
}

impl Default for LoadCollector {
    fn default() -> Self {
        Self::new()
    }
}

impl LoadCollector {
    pub fn new() -> Self {
        Self {
            #[cfg(windows)]
            ewma_1m: 0.0,
            #[cfg(windows)]
            ewma_5m: 0.0,
            #[cfg(windows)]
            ewma_15m: 0.0,
            #[cfg(windows)]
            sample_count: 0,
            #[cfg(windows)]
            last_sample: None,
            #[cfg(windows)]
            pdh_query: WindowsPdhQueueLength::open().ok(),
        }
    }

    pub fn collect(&mut self, config: &LoadConfig, logical_cores: usize) -> LoadSection {
        let now = Utc::now();

        if !config.enabled {
            return LoadSection {
                meta: SectionMeta {
                    status: SectionStatus::Unsupported,
                    quality: Quality::Measured,
                    sampled_at: now,
                    age_seconds: 0.0,
                    errors: vec![serde_json::json!({
                        "code": "E_DISABLED",
                        "message": "load 采集已在配置中禁用"
                    })],
                },
                average_1m: None,
                average_5m: None,
                average_15m: None,
                average_1m_per_core: None,
                processes_running: 0,
                processes_blocked: 0,
                processor_queue_length: None,
            };
        }

        #[cfg(target_os = "linux")]
        {
            self.collect_linux(logical_cores, now)
        }

        #[cfg(windows)]
        {
            self.collect_windows(config, logical_cores, now)
        }

        #[cfg(not(any(windows, target_os = "linux")))]
        {
            let _ = logical_cores;
            LoadSection {
                meta: SectionMeta {
                    status: SectionStatus::Unsupported,
                    quality: Quality::Estimated,
                    sampled_at: now,
                    age_seconds: 0.0,
                    errors: vec![serde_json::json!({
                        "code": "E_UNSUPPORTED_PLATFORM",
                        "message": "当前平台未实现原生系统负载采集"
                    })],
                },
                average_1m: None,
                average_5m: None,
                average_15m: None,
                average_1m_per_core: None,
                processes_running: 0,
                processes_blocked: 0,
                processor_queue_length: None,
            }
        }
    }

    #[cfg(target_os = "linux")]
    fn collect_linux(&mut self, logical_cores: usize, now: chrono::DateTime<Utc>) -> LoadSection {
        match std::fs::read_to_string("/proc/loadavg") {
            Ok(loadavg) => match parse_proc_loadavg(&loadavg) {
                Ok((m1, m5, m15, fallback_running)) => {
                    let (running, blocked) = std::fs::read_to_string("/proc/stat")
                        .map(|s| parse_proc_stat_procs(&s))
                        .unwrap_or((fallback_running, 0));
                    let per_core = (logical_cores > 0).then(|| m1 / logical_cores as f64);
                    LoadSection {
                        meta: SectionMeta {
                            status: SectionStatus::Ok,
                            quality: Quality::Measured,
                            sampled_at: now,
                            age_seconds: 0.0,
                            errors: Vec::new(),
                        },
                        average_1m: Some(m1),
                        average_5m: Some(m5),
                        average_15m: Some(m15),
                        average_1m_per_core: per_core,
                        processes_running: if running > 0 {
                            running
                        } else {
                            fallback_running
                        },
                        processes_blocked: blocked,
                        processor_queue_length: None,
                    }
                }
                Err(e) => LoadSection {
                    meta: SectionMeta {
                        status: SectionStatus::Failed,
                        quality: Quality::Measured,
                        sampled_at: now,
                        age_seconds: 0.0,
                        errors: vec![serde_json::json!({"code": "E_PARSE_LOADAVG", "message": e})],
                    },
                    average_1m: None,
                    average_5m: None,
                    average_15m: None,
                    average_1m_per_core: None,
                    processes_running: 0,
                    processes_blocked: 0,
                    processor_queue_length: None,
                },
            },
            Err(e) => LoadSection {
                meta: SectionMeta {
                    status: SectionStatus::Failed,
                    quality: Quality::Measured,
                    sampled_at: now,
                    age_seconds: 0.0,
                    errors: vec![
                        serde_json::json!({"code": "E_READ_LOADAVG", "message": format!("读取 /proc/loadavg 失败: {e}")}),
                    ],
                },
                average_1m: None,
                average_5m: None,
                average_15m: None,
                average_1m_per_core: None,
                processes_running: 0,
                processes_blocked: 0,
                processor_queue_length: None,
            },
        }
    }

    #[cfg(windows)]
    fn collect_windows(
        &mut self,
        config: &LoadConfig,
        logical_cores: usize,
        now: chrono::DateTime<Utc>,
    ) -> LoadSection {
        if self.pdh_query.is_none() {
            self.pdh_query = WindowsPdhQueueLength::open().ok();
        }

        let qlen = match self.pdh_query.as_ref().and_then(|q| q.sample().ok()) {
            Some(v) => v,
            None => {
                return LoadSection {
                    meta: SectionMeta {
                        status: SectionStatus::Failed,
                        quality: Quality::Estimated,
                        sampled_at: now,
                        age_seconds: 0.0,
                        errors: vec![serde_json::json!({
                            "code": "E_PDH_QUEUE_LENGTH",
                            "message": "读取 Windows PDH System\\Processor Queue Length 失败"
                        })],
                    },
                    average_1m: None,
                    average_5m: None,
                    average_15m: None,
                    average_1m_per_core: None,
                    processes_running: 0,
                    processes_blocked: 0,
                    processor_queue_length: None,
                };
            }
        };

        let instant_now = Instant::now();
        let dt = self
            .last_sample
            .map(|prev| instant_now.duration_since(prev).as_secs_f64().max(0.1))
            .unwrap_or(5.0);
        self.last_sample = Some(instant_now);

        let q_f64 = qlen as f64;
        if self.sample_count == 0 {
            self.ewma_1m = q_f64;
            self.ewma_5m = q_f64;
            self.ewma_15m = q_f64;
        } else {
            let a1 = 1.0 - (-dt / 60.0).exp();
            let a5 = 1.0 - (-dt / 300.0).exp();
            let a15 = 1.0 - (-dt / 900.0).exp();
            self.ewma_1m = self.ewma_1m * (1.0 - a1) + q_f64 * a1;
            self.ewma_5m = self.ewma_5m * (1.0 - a5) + q_f64 * a5;
            self.ewma_15m = self.ewma_15m * (1.0 - a15) + q_f64 * a15;
        }
        self.sample_count += 1;

        // 依据 rust_v1_3.md 4.8.2：积累至少 5 个样本且启用 windows_synthetic 才输出合成负载，否则仅输出真实 processor_queue_length
        let (avg_1m, avg_5m, avg_15m, avg_1m_per_core) =
            if config.windows_synthetic && self.sample_count >= 5 {
                let per_core = (logical_cores > 0).then(|| self.ewma_1m / logical_cores as f64);
                (
                    Some(self.ewma_1m),
                    Some(self.ewma_5m),
                    Some(self.ewma_15m),
                    per_core,
                )
            } else {
                (None, None, None, None)
            };

        LoadSection {
            meta: SectionMeta {
                status: SectionStatus::Ok,
                quality: Quality::Estimated,
                sampled_at: now,
                age_seconds: 0.0,
                errors: Vec::new(),
            },
            average_1m: avg_1m,
            average_5m: avg_5m,
            average_15m: avg_15m,
            average_1m_per_core: avg_1m_per_core,
            processes_running: qlen,
            processes_blocked: 0,
            processor_queue_length: Some(qlen),
        }
    }
}

#[cfg(windows)]
struct WindowsPdhQueueLength {
    query: windows_sys::Win32::System::Performance::PDH_HQUERY,
    counter: windows_sys::Win32::System::Performance::PDH_HCOUNTER,
}

#[cfg(windows)]
unsafe impl Send for WindowsPdhQueueLength {}

#[cfg(windows)]
impl WindowsPdhQueueLength {
    fn open() -> Result<Self, u32> {
        use std::ptr::null_mut;
        use windows_sys::Win32::System::Performance::{
            PdhAddEnglishCounterW, PdhCloseQuery, PdhOpenQueryW,
        };

        let mut query = null_mut();
        let status = unsafe { PdhOpenQueryW(std::ptr::null(), 0, &mut query) };
        if status != 0 {
            return Err(status);
        }

        let counter_path: Vec<u16> = "\\System\\Processor Queue Length\0"
            .encode_utf16()
            .collect();
        let mut counter = null_mut();
        let status =
            unsafe { PdhAddEnglishCounterW(query, counter_path.as_ptr(), 0, &mut counter) };
        if status != 0 {
            unsafe { PdhCloseQuery(query) };
            return Err(status);
        }

        Ok(Self { query, counter })
    }

    fn sample(&self) -> Result<u32, u32> {
        use windows_sys::Win32::System::Performance::{
            PDH_FMT_COUNTERVALUE, PDH_FMT_LONG, PdhCollectQueryData, PdhGetFormattedCounterValue,
        };

        let status = unsafe { PdhCollectQueryData(self.query) };
        if status != 0 {
            return Err(status);
        }

        let mut value = PDH_FMT_COUNTERVALUE::default();
        let status = unsafe {
            PdhGetFormattedCounterValue(
                self.counter,
                PDH_FMT_LONG,
                std::ptr::null_mut(),
                &mut value,
            )
        };
        if status != 0 {
            return Err(status);
        }

        let raw = unsafe { value.Anonymous.longValue };
        Ok(raw.max(0) as u32)
    }
}

#[cfg(windows)]
impl Drop for WindowsPdhQueueLength {
    fn drop(&mut self) {
        if !self.query.is_null() {
            unsafe {
                windows_sys::Win32::System::Performance::PdhCloseQuery(self.query);
            }
        }
    }
}
