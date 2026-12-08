//! Windows 网络接口真实统计采集 (`GetIfTable2`)

use crate::collectors::network::should_keep_interface;
use crate::config::NetworkConfig;
use crate::snapshot::{NetworkInterfaceItem, NetworkSection, Quality, SectionMeta, SectionStatus};
use chrono::{DateTime, Utc};
use std::collections::HashMap;
use std::ffi::OsString;
use std::os::windows::ffi::OsStringExt;
use windows_sys::Win32::NetworkManagement::IpHelper::{
    FreeMibTable, GetIfTable2, MIB_IF_ROW2, MIB_IF_TABLE2, MIB_IF_TYPE_LOOPBACK,
};
use windows_sys::Win32::NetworkManagement::Ndis::IfOperStatusUp;

#[derive(Debug, Clone)]
struct PrevIfaceSample {
    rx_bytes: u64,
    tx_bytes: u64,
    sampled_at: DateTime<Utc>,
}

fn wide_z_to_string(buf: &[u16]) -> String {
    let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    OsString::from_wide(&buf[..len])
        .to_string_lossy()
        .to_string()
}

pub struct WindowsNetworkCollector {
    prev: HashMap<String, PrevIfaceSample>,
}

impl Default for WindowsNetworkCollector {
    fn default() -> Self {
        Self::new()
    }
}

impl WindowsNetworkCollector {
    pub fn new() -> Self {
        Self {
            prev: HashMap::new(),
        }
    }

    pub fn collect_with_config(
        &mut self,
        config: &NetworkConfig,
    ) -> Result<NetworkSection, String> {
        let now = Utc::now();
        if !config.enabled {
            return Ok(NetworkSection {
                meta: SectionMeta {
                    status: SectionStatus::Unsupported,
                    quality: Quality::Measured,
                    sampled_at: now,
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

        let mut table_ptr: *mut MIB_IF_TABLE2 = std::ptr::null_mut();
        let err = unsafe { GetIfTable2(&mut table_ptr) };
        if err != 0 || table_ptr.is_null() {
            return Err(format!("GetIfTable2 调用失败: {err}"));
        }

        let rows: Vec<MIB_IF_ROW2> = unsafe {
            let count = (*table_ptr).NumEntries as usize;
            let first = (*table_ptr).Table.as_ptr();
            let slice = std::slice::from_raw_parts(first, count);
            slice.to_vec()
        };
        unsafe { FreeMibTable(table_ptr as *const core::ffi::c_void) };

        let mut interfaces = Vec::new();
        let mut any_derived = false;

        for row in rows {
            let flags = row.InterfaceAndOperStatusFlags._bitfield;
            let is_filter = (flags & 0x02) != 0;
            let is_endpoint = (flags & 0x80) != 0;
            if is_filter || is_endpoint {
                continue;
            }

            let name = wide_z_to_string(&row.Alias);
            if name.is_empty() {
                continue;
            }
            let desc = wide_z_to_string(&row.Description);

            let is_loopback = row.Type == MIB_IF_TYPE_LOOPBACK;
            if is_loopback && !config.include_loopback {
                continue;
            }

            let is_hardware = (flags & 0x01) != 0;
            let is_tunnel = row.TunnelType != 0 || row.Type == 131;
            let desc_lower = desc.to_lowercase();
            let looks_virtual_desc = desc_lower.contains("virtual")
                || desc_lower.contains("hyper-v")
                || desc_lower.contains("loopback")
                || desc_lower.contains("tap-windows")
                || desc_lower.contains("wintun")
                || desc_lower.contains("wireguard")
                || desc_lower.contains("tailscale")
                || desc_lower.contains("teredo")
                || desc_lower.contains("6to4")
                || desc_lower.contains("ip-https");

            let is_virtual = !is_hardware || is_loopback || is_tunnel || looks_virtual_desc;

            if !should_keep_interface(
                &name,
                is_virtual,
                &config.include_interfaces,
                &config.exclude_interfaces,
                config.ignore_virtual,
            ) {
                continue;
            }

            let is_up = row.OperStatus == IfOperStatusUp;
            let raw_link_bps = row.ReceiveLinkSpeed.max(row.TransmitLinkSpeed);
            let speed_bytes_per_second = if raw_link_bps > 0 && raw_link_bps < u64::MAX {
                Some(raw_link_bps / 8)
            } else {
                None
            };

            let (rx_rate, tx_rate) = if let Some(prev) = self.prev.get(&name) {
                let dt = (now - prev.sampled_at).num_milliseconds() as f64 / 1000.0;
                if dt > 0.05 && row.InOctets >= prev.rx_bytes && row.OutOctets >= prev.tx_bytes {
                    any_derived = true;
                    (
                        Some(row.InOctets.saturating_sub(prev.rx_bytes) as f64 / dt),
                        Some(row.OutOctets.saturating_sub(prev.tx_bytes) as f64 / dt),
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
            } else if is_tunnel {
                "tunnel"
            } else if is_virtual {
                "virtual"
            } else {
                "physical"
            };

            interfaces.push(NetworkInterfaceItem {
                name: name.clone(),
                class: class.to_string(),
                master: None,
                r#virtual: is_virtual,
                up: is_up,
                mtu: row.Mtu,
                speed_bytes_per_second,
                receive_bytes_total: row.InOctets,
                transmit_bytes_total: row.OutOctets,
                receive_packets_total: row.InUcastPkts.saturating_add(row.InNUcastPkts),
                transmit_packets_total: row.OutUcastPkts.saturating_add(row.OutNUcastPkts),
                receive_errors_total: row.InErrors,
                transmit_errors_total: row.OutErrors,
                receive_dropped_total: row.InDiscards,
                transmit_dropped_total: row.OutDiscards,
                receive_bytes_per_second: rx_rate,
                transmit_bytes_per_second: tx_rate,
                receive_utilization_ratio: rx_util,
                transmit_utilization_ratio: tx_util,
            });

            self.prev.insert(
                name,
                PrevIfaceSample {
                    rx_bytes: row.InOctets,
                    tx_bytes: row.OutOctets,
                    sampled_at: now,
                },
            );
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
}
