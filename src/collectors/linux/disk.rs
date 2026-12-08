//! Linux `/proc/diskstats` 磁盘 I/O 采集与解析

use crate::config::DisksConfig;
use crate::snapshot::{DiskItem, DisksSection, Quality, SectionMeta, SectionStatus};
use chrono::{DateTime, Utc};
use std::collections::HashMap;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RawDiskStat {
    pub name: String,
    pub reads_completed: u64,
    pub sectors_read: u64,
    pub read_time_ms: u64,
    pub writes_completed: u64,
    pub sectors_written: u64,
    pub write_time_ms: u64,
    pub io_in_progress: u64,
    pub io_time_ms: u64,
    pub weighted_io_time_ms: u64,
}

/// 解析 `/proc/diskstats` 文本行
pub fn parse_proc_diskstats(content: &str) -> Vec<RawDiskStat> {
    let mut out = Vec::new();
    for line in content.lines() {
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 14 {
            continue;
        }
        let name = parts[2].to_string();
        let parse_u64 = |idx: usize| -> u64 { parts[idx].parse::<u64>().unwrap_or(0) };
        out.push(RawDiskStat {
            name,
            reads_completed: parse_u64(3),
            sectors_read: parse_u64(5),
            read_time_ms: parse_u64(6),
            writes_completed: parse_u64(7),
            sectors_written: parse_u64(9),
            write_time_ms: parse_u64(10),
            io_in_progress: parse_u64(11),
            io_time_ms: parse_u64(12),
            weighted_io_time_ms: parse_u64(13),
        });
    }
    out
}

fn classify_disk(name: &str) -> &'static str {
    if name.starts_with("loop")
        || name.starts_with("ram")
        || name.starts_with("zram")
        || name.starts_with("nbd")
    {
        "virtual"
    } else if name.starts_with("dm-") || name.starts_with("md") {
        "logical"
    } else {
        "physical"
    }
}

/// 启发式判定是否为分区（无 sysfs 时用于单元测试回退）
fn looks_like_partition(name: &str) -> bool {
    if name.starts_with("nvme") || name.starts_with("mmcblk") || name.starts_with("loop") {
        // nvme0n1p1 / mmcblk0p1 / loop0p1
        if let Some(pos) = name.rfind('p')
            && pos > 0
            && name[pos + 1..].chars().all(|c| c.is_ascii_digit())
            && !name[pos + 1..].is_empty()
            && name[..pos]
                .chars()
                .last()
                .is_some_and(|c| c.is_ascii_digit())
        {
            return true;
        }
        false
    } else if name.starts_with("sd")
        || name.starts_with("vd")
        || name.starts_with("hd")
        || name.starts_with("xvd")
    {
        name.chars().last().is_some_and(|c| c.is_ascii_digit())
    } else {
        false
    }
}

pub struct LinuxDiskCollector {
    prev_stats: HashMap<String, (RawDiskStat, DateTime<Utc>)>,
}

impl Default for LinuxDiskCollector {
    fn default() -> Self {
        Self::new()
    }
}

impl LinuxDiskCollector {
    pub fn new() -> Self {
        Self {
            prev_stats: HashMap::new(),
        }
    }

    pub fn collect_from_content(
        &mut self,
        content: &str,
        config: &DisksConfig,
        check_sysfs: bool,
    ) -> DisksSection {
        let now = Utc::now();
        if !config.enabled {
            return DisksSection {
                meta: SectionMeta {
                    status: SectionStatus::Unsupported,
                    quality: Quality::Measured,
                    sampled_at: now,
                    age_seconds: 0.0,
                    errors: vec![serde_json::json!({
                        "code": "E_DISABLED",
                        "message": "disks 采集已在配置中禁用"
                    })],
                },
                truncated: false,
                items: Vec::new(),
            };
        }

        let raw_list = parse_proc_diskstats(content);
        let mut items = Vec::new();
        let mut any_derived = false;

        for curr in raw_list {
            let disk_class = classify_disk(&curr.name);
            if !config.include_virtual && disk_class == "virtual" {
                continue;
            }
            if !config.include_partitions {
                if check_sysfs {
                    let block_dir = format!("/sys/block/{}", curr.name);
                    if !std::path::Path::new(&block_dir).exists()
                        || std::path::Path::new(&format!("{block_dir}/partition")).exists()
                    {
                        continue;
                    }
                } else if looks_like_partition(&curr.name) {
                    continue;
                }
            }

            let read_bytes_total = curr.sectors_read.saturating_mul(512);
            let write_bytes_total = curr.sectors_written.saturating_mul(512);
            let io_time_seconds_total = curr.io_time_ms as f64 / 1000.0;
            let io_time_weighted_seconds_total = curr.weighted_io_time_ms as f64 / 1000.0;

            let (read_bps, write_bps, util, r_lat, w_lat) = if let Some((prev, prev_time)) =
                self.prev_stats.get(&curr.name)
            {
                let dt = (now - *prev_time).num_milliseconds() as f64 / 1000.0;
                let monotonic = curr.sectors_read >= prev.sectors_read
                    && curr.sectors_written >= prev.sectors_written
                    && curr.reads_completed >= prev.reads_completed
                    && curr.writes_completed >= prev.writes_completed;
                if dt > 0.05 && monotonic {
                    any_derived = true;
                    let dr_bytes = curr.sectors_read.saturating_sub(prev.sectors_read) * 512;
                    let dw_bytes = curr.sectors_written.saturating_sub(prev.sectors_written) * 512;
                    let d_reads = curr.reads_completed.saturating_sub(prev.reads_completed);
                    let d_writes = curr.writes_completed.saturating_sub(prev.writes_completed);
                    let d_r_ms = curr.read_time_ms.saturating_sub(prev.read_time_ms);
                    let d_w_ms = curr.write_time_ms.saturating_sub(prev.write_time_ms);
                    let d_io_secs = curr.io_time_ms.saturating_sub(prev.io_time_ms) as f64 / 1000.0;

                    let u = if curr.io_time_ms >= prev.io_time_ms && d_io_secs <= dt * 1.05 {
                        Some((d_io_secs / dt).clamp(0.0, 1.0))
                    } else {
                        None
                    };
                    let rl = (d_reads > 0).then(|| (d_r_ms as f64 / 1000.0) / d_reads as f64);
                    let wl = (d_writes > 0).then(|| (d_w_ms as f64 / 1000.0) / d_writes as f64);

                    (
                        Some(dr_bytes as f64 / dt),
                        Some(dw_bytes as f64 / dt),
                        u,
                        rl,
                        wl,
                    )
                } else {
                    (None, None, None, None, None)
                }
            } else {
                (None, None, None, None, None)
            };

            items.push(DiskItem {
                device: curr.name.clone(),
                disk_class: disk_class.to_string(),
                parent: None,
                read_bytes_total,
                write_bytes_total,
                read_operations_total: curr.reads_completed,
                write_operations_total: curr.writes_completed,
                io_time_seconds_total,
                io_time_weighted_seconds_total,
                in_flight_operations: curr.io_in_progress,
                read_bytes_per_second: read_bps,
                write_bytes_per_second: write_bps,
                utilization_ratio: util,
                read_latency_seconds: r_lat,
                write_latency_seconds: w_lat,
                quality: if read_bps.is_some() {
                    Quality::Derived
                } else {
                    Quality::Measured
                },
            });

            self.prev_stats.insert(curr.name.clone(), (curr, now));
        }

        items.sort_by(|a, b| a.device.cmp(&b.device));

        DisksSection {
            meta: SectionMeta {
                status: SectionStatus::Ok,
                quality: if any_derived {
                    Quality::Derived
                } else {
                    Quality::Measured
                },
                sampled_at: now,
                age_seconds: 0.0,
                errors: Vec::new(),
            },
            truncated: false,
            items,
        }
    }

    #[cfg(target_os = "linux")]
    pub fn collect(&mut self, config: &DisksConfig) -> DisksSection {
        match std::fs::read_to_string("/proc/diskstats") {
            Ok(content) => self.collect_from_content(&content, config, true),
            Err(e) => DisksSection {
                meta: SectionMeta {
                    status: SectionStatus::Failed,
                    quality: Quality::Measured,
                    sampled_at: Utc::now(),
                    age_seconds: 0.0,
                    errors: vec![serde_json::json!({
                        "code": "E_READ_DISKSTATS",
                        "message": format!("读取 /proc/diskstats 失败: {e}")
                    })],
                },
                truncated: false,
                items: Vec::new(),
            },
        }
    }
}
