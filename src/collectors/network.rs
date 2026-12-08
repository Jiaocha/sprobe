use crate::config::NetworkLatencyConfig;
use crate::snapshot::{
    LatencyTargetItem, NetworkLatencySection, NetworkSection, Quality, SectionMeta, SectionStatus,
};
use chrono::{DateTime, Datelike, Utc};
use serde::{Deserialize, Serialize};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::Path;
use std::time::{Duration, Instant};

/// 对单个 TCP `host:port` 执行 `samples` 次连接耗时探测，返回 `(中位数 RTT ms, 丢包率)`
pub fn probe_tcp_rtt(address: &str, timeout_ms: u64, samples: usize) -> (Option<f64>, f64) {
    let count = samples.clamp(1, 5);
    let timeout = Duration::from_millis(timeout_ms.clamp(100, 10_000));
    let Ok(mut addrs) = address.to_socket_addrs() else {
        return (None, 1.0);
    };
    let Some(sock_addr) = addrs.next() else {
        return (None, 1.0);
    };

    let mut rtts = Vec::with_capacity(count);
    for _ in 0..count {
        let start = Instant::now();
        if TcpStream::connect_timeout(&sock_addr, timeout).is_ok() {
            rtts.push(start.elapsed().as_secs_f64() * 1000.0);
        }
    }

    let loss_ratio = (count.saturating_sub(rtts.len())) as f64 / count as f64;
    if rtts.is_empty() {
        (None, loss_ratio)
    } else {
        rtts.sort_by(|a, b| a.total_cmp(b));
        let mid = rtts[rtts.len() / 2];
        (Some(mid), loss_ratio)
    }
}

/// 慢周期 TCP RTT 延迟探测缓存管理器（避免在 10s fast 周期中重复阻塞网络）
#[derive(Default)]
pub struct LatencyProbeManager {
    last_probed_at: Option<Instant>,
    cached: Option<NetworkLatencySection>,
}

impl LatencyProbeManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn collect(&mut self, config: &NetworkLatencyConfig) -> Option<NetworkLatencySection> {
        if !config.enabled || config.targets.is_empty() {
            return None;
        }

        let interval = Duration::from_secs(config.interval_seconds.max(10));
        if let (Some(prev), Some(cached)) = (self.last_probed_at, self.cached.as_ref())
            && prev.elapsed() < interval
        {
            return Some(cached.clone());
        }

        let now = Utc::now();
        let mut items = Vec::with_capacity(config.targets.len());
        let mut errors = Vec::new();
        let mut ok_count = 0usize;

        for target in &config.targets {
            let (rtt_ms, loss_ratio) = probe_tcp_rtt(
                &target.address,
                config.timeout_ms,
                config.samples_per_target,
            );
            if rtt_ms.is_some() {
                ok_count += 1;
            } else {
                errors.push(serde_json::json!({
                    "code": "E_TCP_RTT_TIMEOUT",
                    "target": target.address,
                    "message": format!("TCP 连接 {} 超时或失败", target.address)
                }));
            }
            items.push(LatencyTargetItem {
                name: target.name.clone(),
                address: target.address.clone(),
                rtt_ms,
                loss_ratio,
                sampled_at: now,
            });
        }

        let status = if ok_count == items.len() {
            SectionStatus::Ok
        } else if ok_count > 0 {
            SectionStatus::Partial
        } else {
            SectionStatus::Failed
        };

        let sec = NetworkLatencySection {
            meta: SectionMeta {
                status,
                quality: Quality::Measured,
                sampled_at: now,
                age_seconds: 0.0,
                errors,
            },
            targets: items,
        };
        self.last_probed_at = Some(Instant::now());
        self.cached = Some(sec.clone());
        Some(sec)
    }
}

/// 按契约与配置计算当前节点用于出账统计的真实出站字节总数：
/// - 若显式配置 `aggregate_interfaces`，仅求和匹配该列表的接口；
/// - 否则默认仅求和 `class == "physical" && master.is_none()` 的物理网卡，避免容器/网桥重复计费。
pub fn compute_outbound_tx_total(
    section: &NetworkSection,
    aggregate_patterns: &[String],
) -> Option<u64> {
    if section.interfaces.is_empty() {
        return None;
    }

    let mut total = 0u64;
    let mut matched = 0usize;

    for iface in &section.interfaces {
        let include = if !aggregate_patterns.is_empty() {
            aggregate_patterns
                .iter()
                .any(|pat| matches_pattern(pat, &iface.name))
        } else {
            iface.class == "physical" && iface.master.is_none()
        };

        if include {
            total = total.saturating_add(iface.transmit_bytes_total);
            matched += 1;
        }
    }

    if matched > 0 { Some(total) } else { None }
}

/// 通用通配符网卡匹配（支持精确匹配、前缀 `eth*`、后缀 `*0` 或全部 `*`）
pub fn matches_pattern(pattern: &str, name: &str) -> bool {
    if pattern == "*" {
        return true;
    }
    if let Some(prefix) = pattern.strip_suffix('*') {
        name.starts_with(prefix)
    } else if let Some(suffix) = pattern.strip_prefix('*') {
        name.ends_with(suffix)
    } else {
        pattern == name
    }
}

/// 判定是否应当保留此网卡（应用包含白名单、排除黑名单与虚拟过滤）
pub fn should_keep_interface(
    name: &str,
    is_virtual: bool,
    include_patterns: &[String],
    exclude_patterns: &[String],
    ignore_virtual: bool,
) -> bool {
    if ignore_virtual && is_virtual {
        return false;
    }
    for pat in exclude_patterns {
        if matches_pattern(pat, name) {
            return false;
        }
    }
    if !include_patterns.is_empty() {
        return include_patterns
            .iter()
            .any(|pat| matches_pattern(pat, name));
    }
    true
}

/// 周期出账流量状态管理器
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CycleTrafficManager {
    pub current_cycle_start: DateTime<Utc>,
    pub cycle_outbound_bytes: u64,
    pub last_total_tx: Option<u64>,
}

impl CycleTrafficManager {
    pub fn new(cycle_start_day: u8) -> Self {
        let now = Utc::now();
        let cycle_start = Self::calculate_cycle_start(now, cycle_start_day);
        Self {
            current_cycle_start: cycle_start,
            cycle_outbound_bytes: 0,
            last_total_tx: None,
        }
    }

    /// 根据指定日计算最近一个出账周期的起点
    pub fn calculate_cycle_start(now: DateTime<Utc>, cycle_start_day: u8) -> DateTime<Utc> {
        let day = cycle_start_day.clamp(1, 28) as u32;
        let year = now.year();
        let month = now.month();

        if now.day() >= day {
            chrono::NaiveDate::from_ymd_opt(year, month, day)
                .unwrap_or_else(|| chrono::NaiveDate::from_ymd_opt(year, month, 1).unwrap())
                .and_hms_opt(0, 0, 0)
                .unwrap()
                .and_utc()
        } else {
            // 上个月该日
            let (prev_year, prev_month) = if month == 1 {
                (year - 1, 12)
            } else {
                (year, month - 1)
            };
            chrono::NaiveDate::from_ymd_opt(prev_year, prev_month, day)
                .unwrap_or_else(|| {
                    chrono::NaiveDate::from_ymd_opt(prev_year, prev_month, 1).unwrap()
                })
                .and_hms_opt(0, 0, 0)
                .unwrap()
                .and_utc()
        }
    }

    /// 从文件加载或创建
    pub fn load_or_init(dir: &Path, cycle_start_day: u8) -> Self {
        let file = dir.join("cycle_traffic.json");
        if let Ok(content) = std::fs::read_to_string(&file)
            && let Ok(mgr) = serde_json::from_str::<Self>(&content)
        {
            return mgr;
        }
        Self::new(cycle_start_day)
    }

    pub fn save(&self, dir: &Path) {
        let file = dir.join("cycle_traffic.json");
        let _ = std::fs::create_dir_all(dir);
        if let Ok(content) = serde_json::to_string(self) {
            let _ = std::fs::write(&file, content);
        }
    }

    /// 累计当期出站总流量
    pub fn update(&mut self, current_total_tx: u64, now: DateTime<Utc>, cycle_start_day: u8) {
        let expected_cycle_start = Self::calculate_cycle_start(now, cycle_start_day);

        // 如果周期跨越了，重置本周期出站流量
        if expected_cycle_start > self.current_cycle_start {
            self.current_cycle_start = expected_cycle_start;
            self.cycle_outbound_bytes = 0;
            self.last_total_tx = Some(current_total_tx);
            return;
        }

        if let Some(last_tx) = self.last_total_tx {
            if current_total_tx >= last_tx {
                let delta = current_total_tx - last_tx;
                self.cycle_outbound_bytes = self.cycle_outbound_bytes.saturating_add(delta);
            } else {
                // 网卡计数器重置（如重启），取当前值作为基线
                self.cycle_outbound_bytes =
                    self.cycle_outbound_bytes.saturating_add(current_total_tx);
            }
        }

        self.last_total_tx = Some(current_total_tx);
    }
}
