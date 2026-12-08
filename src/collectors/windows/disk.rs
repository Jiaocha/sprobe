//! Windows 物理磁盘 I/O 真实采集 (`IOCTL_DISK_PERFORMANCE`)

use crate::config::DisksConfig;
use crate::snapshot::{DiskItem, DisksSection, Quality, SectionMeta, SectionStatus};
use chrono::{DateTime, Utc};
use std::collections::HashMap;
use std::mem::size_of;
use windows_sys::Win32::Foundation::{
    CloseHandle, ERROR_FILE_NOT_FOUND, GetLastError, INVALID_HANDLE_VALUE,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
};
use windows_sys::Win32::System::IO::DeviceIoControl;
use windows_sys::Win32::System::Ioctl::{DISK_PERFORMANCE, IOCTL_DISK_PERFORMANCE};

#[derive(Debug, Clone)]
struct PrevDiskPerf {
    read_bytes: u64,
    write_bytes: u64,
    read_ops: u64,
    write_ops: u64,
    read_time_100ns: u64,
    write_time_100ns: u64,
    idle_time_100ns: u64,
    sampled_at: DateTime<Utc>,
}

pub struct WindowsDiskCollector {
    prev: HashMap<String, PrevDiskPerf>,
}

impl Default for WindowsDiskCollector {
    fn default() -> Self {
        Self::new()
    }
}

impl WindowsDiskCollector {
    pub fn new() -> Self {
        Self {
            prev: HashMap::new(),
        }
    }

    pub fn collect(&mut self, config: &DisksConfig) -> DisksSection {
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

        let mut items = Vec::new();
        let mut errors = Vec::new();
        let mut any_derived = false;

        for idx in 0..16u32 {
            let dev_name = format!("PhysicalDrive{idx}");
            let win_path: Vec<u16> = format!("\\\\.\\{dev_name}\0").encode_utf16().collect();

            let handle = unsafe {
                CreateFileW(
                    win_path.as_ptr(),
                    0,
                    FILE_SHARE_READ | FILE_SHARE_WRITE,
                    std::ptr::null(),
                    OPEN_EXISTING,
                    0,
                    std::ptr::null_mut(),
                )
            };

            if handle == INVALID_HANDLE_VALUE {
                let err = unsafe { GetLastError() };
                if err == ERROR_FILE_NOT_FOUND {
                    break;
                }
                errors.push(serde_json::json!({
                    "code": "E_DISK_OPEN",
                    "device": dev_name,
                    "win32_error": err
                }));
                continue;
            }

            let mut perf = DISK_PERFORMANCE::default();
            let mut bytes_returned = 0u32;
            let ok = unsafe {
                DeviceIoControl(
                    handle,
                    IOCTL_DISK_PERFORMANCE,
                    std::ptr::null(),
                    0,
                    &mut perf as *mut DISK_PERFORMANCE as *mut core::ffi::c_void,
                    size_of::<DISK_PERFORMANCE>() as u32,
                    &mut bytes_returned,
                    std::ptr::null_mut(),
                )
            };
            unsafe { CloseHandle(handle) };

            if ok == 0 {
                let err = unsafe { GetLastError() };
                errors.push(serde_json::json!({
                    "code": "E_DISK_IOCTL",
                    "device": dev_name,
                    "win32_error": err
                }));
                continue;
            }

            let read_bytes = perf.BytesRead.max(0) as u64;
            let write_bytes = perf.BytesWritten.max(0) as u64;
            let read_ops = perf.ReadCount as u64;
            let write_ops = perf.WriteCount as u64;
            let read_time_100ns = perf.ReadTime.max(0) as u64;
            let write_time_100ns = perf.WriteTime.max(0) as u64;
            let idle_time_100ns = perf.IdleTime.max(0) as u64;
            let active_time_secs =
                (read_time_100ns.saturating_add(write_time_100ns)) as f64 / 10_000_000.0;

            let (read_bps, write_bps, util, r_lat, w_lat) = if let Some(prev) =
                self.prev.get(&dev_name)
            {
                let dt = (now - prev.sampled_at).num_milliseconds() as f64 / 1000.0;
                if dt > 0.05 && read_bytes >= prev.read_bytes && write_bytes >= prev.write_bytes {
                    any_derived = true;
                    let dr = read_bytes.saturating_sub(prev.read_bytes) as f64 / dt;
                    let dw = write_bytes.saturating_sub(prev.write_bytes) as f64 / dt;
                    let d_ro = read_ops.saturating_sub(prev.read_ops);
                    let d_wo = write_ops.saturating_sub(prev.write_ops);
                    let d_rt_secs =
                        read_time_100ns.saturating_sub(prev.read_time_100ns) as f64 / 10_000_000.0;
                    let d_wt_secs = write_time_100ns.saturating_sub(prev.write_time_100ns) as f64
                        / 10_000_000.0;
                    let d_idle_secs =
                        idle_time_100ns.saturating_sub(prev.idle_time_100ns) as f64 / 10_000_000.0;

                    let u = if idle_time_100ns >= prev.idle_time_100ns {
                        Some((1.0 - (d_idle_secs / dt)).clamp(0.0, 1.0))
                    } else {
                        None
                    };
                    let rl = (d_ro > 0).then(|| d_rt_secs / d_ro as f64);
                    let wl = (d_wo > 0).then(|| d_wt_secs / d_wo as f64);
                    (Some(dr), Some(dw), u, rl, wl)
                } else {
                    (None, None, None, None, None)
                }
            } else {
                (None, None, None, None, None)
            };

            items.push(DiskItem {
                device: dev_name.clone(),
                disk_class: "physical".to_string(),
                parent: None,
                read_bytes_total: read_bytes,
                write_bytes_total: write_bytes,
                read_operations_total: read_ops,
                write_operations_total: write_ops,
                io_time_seconds_total: active_time_secs,
                io_time_weighted_seconds_total: active_time_secs,
                in_flight_operations: perf.QueueDepth as u64,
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

            self.prev.insert(
                dev_name,
                PrevDiskPerf {
                    read_bytes,
                    write_bytes,
                    read_ops,
                    write_ops,
                    read_time_100ns,
                    write_time_100ns,
                    idle_time_100ns,
                    sampled_at: now,
                },
            );
        }

        let status = if items.is_empty() && !errors.is_empty() {
            SectionStatus::Unsupported
        } else if !items.is_empty() && !errors.is_empty() {
            SectionStatus::Partial
        } else {
            SectionStatus::Ok
        };

        DisksSection {
            meta: SectionMeta {
                status,
                quality: if any_derived {
                    Quality::Derived
                } else {
                    Quality::Measured
                },
                sampled_at: now,
                age_seconds: 0.0,
                errors,
            },
            truncated: false,
            items,
        }
    }
}
