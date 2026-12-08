//! Linux /proc/net/dev 网络接口指标采集与解析

use crate::snapshot::{NetworkInterfaceItem, NetworkSection, Quality, SectionMeta, SectionStatus};
use chrono::Utc;
use std::collections::HashMap;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RawNetDevEntry {
    pub name: String,
    pub rx_bytes: u64,
    pub rx_packets: u64,
    pub rx_errors: u64,
    pub rx_dropped: u64,
    pub tx_bytes: u64,
    pub tx_packets: u64,
    pub tx_errors: u64,
    pub tx_dropped: u64,
}

/// 解析 /proc/net/dev
pub fn parse_proc_net_dev(content: &str) -> Vec<RawNetDevEntry> {
    let mut list = Vec::new();

    for line in content.lines() {
        if !line.contains(':') {
            continue;
        }

        let (name_part, stats_part) = match line.split_once(':') {
            Some(pair) => pair,
            None => continue,
        };

        let name = name_part.trim().to_string();
        let fields: Vec<u64> = stats_part
            .split_whitespace()
            .filter_map(|s| s.parse::<u64>().ok())
            .collect();

        if fields.len() < 16 {
            continue;
        }

        list.push(RawNetDevEntry {
            name,
            rx_bytes: fields[0],
            rx_packets: fields[1],
            rx_errors: fields[2],
            rx_dropped: fields[3],
            tx_bytes: fields[8],
            tx_packets: fields[9],
            tx_errors: fields[10],
            tx_dropped: fields[11],
        });
    }

    list
}

/// Linux 网络采集器
pub struct LinuxNetworkCollector {
    prev_entries: HashMap<String, (RawNetDevEntry, chrono::DateTime<Utc>)>,
}

impl Default for LinuxNetworkCollector {
    fn default() -> Self {
        Self::new()
    }
}

impl LinuxNetworkCollector {
    pub fn new() -> Self {
        Self {
            prev_entries: HashMap::new(),
        }
    }

    pub fn collect_from_content(&mut self, content: &str) -> Result<NetworkSection, String> {
        self.collect_from_content_with_filter(content, &[], &[], false)
    }

    pub fn collect_from_content_with_filter(
        &mut self,
        content: &str,
        include_patterns: &[String],
        exclude_patterns: &[String],
        ignore_virtual: bool,
    ) -> Result<NetworkSection, String> {
        self.collect_internal(
            content,
            include_patterns,
            exclude_patterns,
            ignore_virtual,
            false,
            false,
            false,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn collect_internal(
        &mut self,
        content: &str,
        include_patterns: &[String],
        exclude_patterns: &[String],
        ignore_virtual: bool,
        include_loopback: bool,
        include_slaves: bool,
        read_sysfs: bool,
    ) -> Result<NetworkSection, String> {
        let entries = parse_proc_net_dev(content);
        let now = Utc::now();
        let mut interfaces = Vec::new();
        let mut any_derived = false;

        for curr in entries {
            let is_loopback = curr.name == "lo" || curr.name.starts_with("lo:");
            if is_loopback && !include_loopback {
                continue;
            }

            let sysfs_base = format!("/sys/class/net/{}", curr.name);
            let master = if read_sysfs {
                std::fs::read_link(format!("{sysfs_base}/master"))
                    .ok()
                    .and_then(|p| p.file_name().map(|n| n.to_string_lossy().to_string()))
            } else {
                None
            };
            if master.is_some() && !include_slaves {
                continue;
            }

            let is_virtual = if read_sysfs {
                std::path::Path::new(&format!("/sys/devices/virtual/net/{}", curr.name)).exists()
                    || is_loopback
            } else {
                is_loopback
                    || curr.name.starts_with("docker")
                    || curr.name.starts_with("veth")
                    || curr.name.starts_with("br-")
                    || curr.name.starts_with("cni")
                    || curr.name.starts_with("tailscale")
            };

            // 应用网卡过滤规则
            if !crate::collectors::network::should_keep_interface(
                &curr.name,
                is_virtual,
                include_patterns,
                exclude_patterns,
                ignore_virtual,
            ) {
                continue;
            }

            let (up, mtu, speed_bytes_per_second) = if read_sysfs {
                let up_val = std::fs::read_to_string(format!("{sysfs_base}/operstate"))
                    .map(|s| s.trim() == "up")
                    .unwrap_or(true);
                let mtu_val = std::fs::read_to_string(format!("{sysfs_base}/mtu"))
                    .ok()
                    .and_then(|s| s.trim().parse::<u32>().ok())
                    .unwrap_or(1500);
                let speed_val = std::fs::read_to_string(format!("{sysfs_base}/speed"))
                    .ok()
                    .and_then(|s| s.trim().parse::<i64>().ok())
                    .and_then(|mbps| (mbps > 0).then(|| (mbps as u64) * 125_000));
                (up_val, mtu_val, speed_val)
            } else {
                (true, 1500, None)
            };

            let (rx_rate, tx_rate) =
                if let Some((prev, prev_time)) = self.prev_entries.get(&curr.name) {
                    let delta_secs = (now - *prev_time).num_milliseconds() as f64 / 1000.0;
                    if delta_secs > 0.05
                        && curr.rx_bytes >= prev.rx_bytes
                        && curr.tx_bytes >= prev.tx_bytes
                    {
                        any_derived = true;
                        let rx_delta = curr.rx_bytes.saturating_sub(prev.rx_bytes);
                        let tx_delta = curr.tx_bytes.saturating_sub(prev.tx_bytes);
                        (
                            Some(rx_delta as f64 / delta_secs),
                            Some(tx_delta as f64 / delta_secs),
                        )
                    } else {
                        (None, None)
                    }
                } else {
                    (None, None)
                };

            let (rx_util, tx_util) = if let Some(speed) = speed_bytes_per_second {
                if speed > 0 {
                    (
                        rx_rate.map(|r| (r / speed as f64).clamp(0.0, 1.0)),
                        tx_rate.map(|t| (t / speed as f64).clamp(0.0, 1.0)),
                    )
                } else {
                    (None, None)
                }
            } else {
                (None, None)
            };

            let class = if is_loopback {
                "loopback"
            } else if curr.name.starts_with("veth") {
                "veth"
            } else if curr.name.starts_with("br-") || curr.name.starts_with("docker") {
                "bridge"
            } else if curr.name.starts_with("tun")
                || curr.name.starts_with("wg")
                || curr.name.starts_with("tailscale")
            {
                "tunnel"
            } else if is_virtual {
                "virtual"
            } else {
                "physical"
            };

            interfaces.push(NetworkInterfaceItem {
                name: curr.name.clone(),
                class: class.to_string(),
                master,
                r#virtual: is_virtual,
                up,
                mtu,
                speed_bytes_per_second,
                receive_bytes_total: curr.rx_bytes,
                transmit_bytes_total: curr.tx_bytes,
                receive_packets_total: curr.rx_packets,
                transmit_packets_total: curr.tx_packets,
                receive_errors_total: curr.rx_errors,
                transmit_errors_total: curr.tx_errors,
                receive_dropped_total: curr.rx_dropped,
                transmit_dropped_total: curr.tx_dropped,
                receive_bytes_per_second: rx_rate,
                transmit_bytes_per_second: tx_rate,
                receive_utilization_ratio: rx_util,
                transmit_utilization_ratio: tx_util,
            });

            self.prev_entries.insert(curr.name.clone(), (curr, now));
        }

        interfaces.sort_by(|a, b| a.name.cmp(&b.name));

        Ok(NetworkSection {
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
            interfaces,
            cycle_outbound_bytes: None,
            cycle_limit_bytes: None,
            cycle_outbound_ratio: None,
            latency: None,
        })
    }

    #[cfg(target_os = "linux")]
    pub fn collect(&mut self) -> Result<NetworkSection, String> {
        let content = std::fs::read_to_string("/proc/net/dev")
            .map_err(|e| format!("读取 /proc/net/dev 失败: {e}"))?;
        self.collect_from_content(&content)
    }

    #[cfg(target_os = "linux")]
    pub fn collect_with_config(
        &mut self,
        config: &crate::config::NetworkConfig,
    ) -> Result<NetworkSection, String> {
        if !config.enabled {
            return Ok(NetworkSection {
                meta: SectionMeta {
                    status: SectionStatus::Unsupported,
                    quality: Quality::Measured,
                    sampled_at: Utc::now(),
                    age_seconds: 0.0,
                    errors: vec![serde_json::json!({
                        "code": "E_DISABLED",
                        "message": "network 采集已在配置中禁用"
                    })],
                },
                truncated: false,
                interfaces: Vec::new(),
                cycle_outbound_bytes: None,
                cycle_limit_bytes: None,
                cycle_outbound_ratio: None,
                latency: None,
            });
        }
        let content = std::fs::read_to_string("/proc/net/dev")
            .map_err(|e| format!("读取 /proc/net/dev 失败: {e}"))?;
        self.collect_internal(
            &content,
            &config.include_interfaces,
            &config.exclude_interfaces,
            config.ignore_virtual,
            config.include_loopback,
            config.include_slaves,
            true,
        )
    }
}
