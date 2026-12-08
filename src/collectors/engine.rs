//! 统一主机指标采集引擎（供 `--once` 与常驻调度共用，消除双份拼装与模拟值）

use crate::collectors::network::{
    CycleTrafficManager, LatencyProbeManager, compute_outbound_tx_total,
};
use crate::collectors::{LoadCollector, UptimeCollector, collect_host_meta};
use crate::config::SprobeConfig;
use crate::health::HealthEngine;
#[cfg(not(any(windows, target_os = "linux")))]
use crate::snapshot::DisksSection;
use crate::snapshot::{
    AgentMeta, Capabilities, CollectionMeta, EventItem, FilesystemsSection, NetworkSection,
    ProcessesSection, Quality, SectionMeta, SectionStatus, Snapshot,
};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;
use uuid::Uuid;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct AgentState {
    pub last_sequence: u64,
}

/// 读取或生成持久化 `agent_id`（`persist = false` 时仅尝试只读读取，不写盘）
pub fn load_or_create_agent_id(dir: &Path, persist: bool) -> Uuid {
    let id_file = dir.join("agent_id");
    if let Ok(content) = std::fs::read_to_string(&id_file)
        && let Ok(id) = Uuid::parse_str(content.trim())
    {
        return id;
    }
    let new_id = Uuid::new_v4();
    if persist && std::fs::create_dir_all(dir).is_ok() {
        let _ = std::fs::write(&id_file, new_id.to_string());
    }
    new_id
}

pub fn load_state_sequence(dir: &Path, state_file: &str) -> u64 {
    let path = dir.join(state_file);
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str::<AgentState>(&s).ok())
        .map(|st| st.last_sequence)
        .unwrap_or(0)
}

pub fn save_state_sequence(dir: &Path, state_file: &str, sequence: u64) {
    if std::fs::create_dir_all(dir).is_ok() {
        let path = dir.join(state_file);
        let state = AgentState {
            last_sequence: sequence,
        };
        if let Ok(content) = serde_json::to_string(&state) {
            let _ = std::fs::write(path, content);
        }
    }
}

pub struct HostCollector {
    uptime: UptimeCollector,
    load: LoadCollector,
    latency: LatencyProbeManager,
    #[cfg(windows)]
    cpu: crate::collectors::WindowsCpuCollector,
    #[cfg(windows)]
    memory: crate::collectors::WindowsMemoryCollector,
    #[cfg(windows)]
    filesystem: crate::collectors::WindowsFilesystemCollector,
    #[cfg(windows)]
    disk: crate::collectors::WindowsDiskCollector,
    #[cfg(windows)]
    network: crate::collectors::WindowsNetworkCollector,
    #[cfg(windows)]
    process: crate::collectors::WindowsProcessCollector,
    #[cfg(target_os = "linux")]
    cpu: crate::collectors::LinuxCpuCollector,
    #[cfg(target_os = "linux")]
    memory: crate::collectors::LinuxMemoryCollector,
    #[cfg(target_os = "linux")]
    filesystem: crate::collectors::LinuxFilesystemCollector,
    #[cfg(target_os = "linux")]
    disk: crate::collectors::LinuxDiskCollector,
    #[cfg(target_os = "linux")]
    network: crate::collectors::LinuxNetworkCollector,
    #[cfg(target_os = "linux")]
    process: crate::collectors::LinuxProcessCollector,
    #[cfg(not(any(windows, target_os = "linux")))]
    cpu: crate::collectors::FallbackCpuCollector,
    #[cfg(not(any(windows, target_os = "linux")))]
    memory: crate::collectors::FallbackMemoryCollector,
    #[cfg(not(any(windows, target_os = "linux")))]
    filesystem: crate::collectors::FallbackFilesystemCollector,
    #[cfg(not(any(windows, target_os = "linux")))]
    process: crate::collectors::FallbackProcessCollector,
}

impl Default for HostCollector {
    fn default() -> Self {
        Self::new()
    }
}

impl HostCollector {
    pub fn new() -> Self {
        Self {
            uptime: UptimeCollector::new(),
            load: LoadCollector::new(),
            latency: LatencyProbeManager::new(),
            #[cfg(windows)]
            cpu: crate::collectors::WindowsCpuCollector::new(),
            #[cfg(windows)]
            memory: crate::collectors::WindowsMemoryCollector::new(),
            #[cfg(windows)]
            filesystem: crate::collectors::WindowsFilesystemCollector::new(),
            #[cfg(windows)]
            disk: crate::collectors::WindowsDiskCollector::new(),
            #[cfg(windows)]
            network: crate::collectors::WindowsNetworkCollector::new(),
            #[cfg(windows)]
            process: crate::collectors::WindowsProcessCollector::new(),
            #[cfg(target_os = "linux")]
            cpu: crate::collectors::LinuxCpuCollector::new(),
            #[cfg(target_os = "linux")]
            memory: crate::collectors::LinuxMemoryCollector::new(),
            #[cfg(target_os = "linux")]
            filesystem: crate::collectors::LinuxFilesystemCollector::new(),
            #[cfg(target_os = "linux")]
            disk: crate::collectors::LinuxDiskCollector::new(),
            #[cfg(target_os = "linux")]
            network: crate::collectors::LinuxNetworkCollector::new(),
            #[cfg(target_os = "linux")]
            process: crate::collectors::LinuxProcessCollector::new(),
            #[cfg(not(any(windows, target_os = "linux")))]
            cpu: crate::collectors::FallbackCpuCollector::new(),
            #[cfg(not(any(windows, target_os = "linux")))]
            memory: crate::collectors::FallbackMemoryCollector::new(),
            #[cfg(not(any(windows, target_os = "linux")))]
            filesystem: crate::collectors::FallbackFilesystemCollector::new(),
            #[cfg(not(any(windows, target_os = "linux")))]
            process: crate::collectors::FallbackProcessCollector::new(),
        }
    }

    /// 第 0 轮基线预热（建立 CPU / 磁盘 / 网卡 / 负载 差分基线）
    pub fn warmup(&mut self, config: &SprobeConfig) {
        let _ = self.cpu.collect();
        #[cfg(windows)]
        {
            let _ = self.disk.collect(&config.disks);
            let _ = self.network.collect_with_config(&config.network);
        }
        #[cfg(target_os = "linux")]
        {
            let _ = self.disk.collect(&config.disks);
            let _ = self.network.collect_with_config(&config.network);
        }
        let cores = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1);
        let _ = self.load.collect(&config.load, cores);
    }

    #[allow(clippy::too_many_arguments)]
    pub fn collect_snapshot(
        &mut self,
        sequence: u64,
        warmup: bool,
        agent_id: Uuid,
        instance_id: Uuid,
        config: &SprobeConfig,
        health_engine: &mut HealthEngine,
        traffic_mgr: &mut CycleTrafficManager,
        persist_cycle_dir: Option<&Path>,
        wal_pending: u64,
        last_push_auth_failed: bool,
    ) -> Result<Snapshot, String> {
        let now = Utc::now();
        let (uptime_section, boot_time) = self.uptime.collect()?;
        let host_meta = collect_host_meta(boot_time);
        let cpu = self.cpu.collect()?;
        let memory = self.memory.collect()?;

        let fallback_meta = |status: SectionStatus, msg: &str| SectionMeta {
            status,
            quality: Quality::Measured,
            sampled_at: now,
            age_seconds: 0.0,
            errors: vec![serde_json::json!({ "message": msg })],
        };

        let filesystems = if config.filesystems.enabled {
            self.filesystem
                .collect()
                .unwrap_or_else(|e| FilesystemsSection {
                    meta: fallback_meta(SectionStatus::Failed, &e),
                    truncated: false,
                    items: Vec::new(),
                })
        } else {
            FilesystemsSection {
                meta: fallback_meta(SectionStatus::Unsupported, "filesystems 采集已禁用"),
                truncated: false,
                items: Vec::new(),
            }
        };

        #[cfg(any(windows, target_os = "linux"))]
        let disks = self.disk.collect(&config.disks);
        #[cfg(not(any(windows, target_os = "linux")))]
        let disks = DisksSection {
            meta: SectionMeta {
                status: SectionStatus::Unsupported,
                quality: Quality::Estimated,
                sampled_at: now,
                age_seconds: 0.0,
                errors: vec![serde_json::json!({
                    "code": "E_UNSUPPORTED_PLATFORM",
                    "message": "当前平台未实现磁盘 I/O 采集"
                })],
            },
            truncated: false,
            items: Vec::new(),
        };

        #[cfg(any(windows, target_os = "linux"))]
        let mut network = self
            .network
            .collect_with_config(&config.network)
            .unwrap_or_else(|e| NetworkSection {
                meta: fallback_meta(SectionStatus::Failed, &e),
                truncated: false,
                interfaces: Vec::new(),
                cycle_outbound_bytes: None,
                cycle_limit_bytes: None,
                cycle_outbound_ratio: None,
                latency: None,
            });
        #[cfg(not(any(windows, target_os = "linux")))]
        let mut network = NetworkSection {
            meta: SectionMeta {
                status: SectionStatus::Unsupported,
                quality: Quality::Estimated,
                sampled_at: now,
                age_seconds: 0.0,
                errors: vec![serde_json::json!({
                    "code": "E_UNSUPPORTED_PLATFORM",
                    "message": "当前平台未实现网络接口采集"
                })],
            },
            truncated: false,
            interfaces: Vec::new(),
            cycle_outbound_bytes: None,
            cycle_limit_bytes: None,
            cycle_outbound_ratio: None,
            latency: None,
        };

        // 真实月度出账周期出站流量累计（绝不用模拟值递增）
        if config.network.cycle.enabled {
            if let Some(total_tx) =
                compute_outbound_tx_total(&network, &config.network.aggregate_interfaces)
            {
                traffic_mgr.update(total_tx, now, config.network.cycle.cycle_start_day);
                if let Some(dir) = persist_cycle_dir {
                    traffic_mgr.save(dir);
                }
            }

            network.cycle_outbound_bytes = Some(traffic_mgr.cycle_outbound_bytes);
            if config.network.cycle.monthly_outbound_limit_bytes > 0 {
                network.cycle_limit_bytes = Some(config.network.cycle.monthly_outbound_limit_bytes);
                network.cycle_outbound_ratio = Some(
                    traffic_mgr.cycle_outbound_bytes as f64
                        / config.network.cycle.monthly_outbound_limit_bytes as f64,
                );
            }
        }

        // 可选慢周期 TCP RTT 延迟探测（未开启时保持 None 整键省略）
        network.latency = self.latency.collect(&config.network.latency);

        let load = self.load.collect(&config.load, cpu.logical_count);

        let processes = if config.processes.enabled {
            self.process
                .collect(config.processes.top_n, &config.processes.watch)
                .unwrap_or_else(|e| ProcessesSection {
                    meta: fallback_meta(SectionStatus::Failed, &e),
                    visibility: "full".to_string(),
                    count: 0,
                    running_count: 0,
                    sleeping_count: 0,
                    blocked_count: 0,
                    zombie_count: 0,
                    thread_count: 0,
                    truncated: false,
                    top: Vec::new(),
                    watch: Vec::new(),
                })
        } else {
            ProcessesSection {
                meta: fallback_meta(SectionStatus::Unsupported, "processes 采集已禁用"),
                visibility: "full".to_string(),
                count: 0,
                running_count: 0,
                sleeping_count: 0,
                blocked_count: 0,
                zombie_count: 0,
                thread_count: 0,
                truncated: false,
                top: Vec::new(),
                watch: Vec::new(),
            }
        };

        let health = health_engine.evaluate_with_network(
            &cpu,
            &memory,
            &filesystems,
            &processes,
            Some(&network),
            wal_pending,
            last_push_auth_failed,
        );

        let mut unsupported_reasons = HashMap::new();
        for (name, status) in [
            ("cpu", cpu.meta.status),
            ("memory", memory.meta.status),
            ("filesystems", filesystems.meta.status),
            ("disks", disks.meta.status),
            ("network", network.meta.status),
            ("load", load.meta.status),
            ("processes", processes.meta.status),
        ] {
            if status == SectionStatus::Unsupported {
                unsupported_reasons.insert(
                    name.to_string(),
                    format!("{name} 采集在当前运行环境受限或未启用"),
                );
            }
        }

        let partial = [
            cpu.meta.status,
            memory.meta.status,
            filesystems.meta.status,
            disks.meta.status,
            network.meta.status,
            load.meta.status,
            processes.meta.status,
        ]
        .iter()
        .any(|s| *s != SectionStatus::Ok);

        let agent_hostname = if !config.agent.hostname.trim().is_empty() {
            config.agent.hostname.clone()
        } else {
            host_meta.hostname.clone()
        };

        let capabilities = Capabilities {
            cpu_modes: cfg!(target_os = "linux"),
            cpu_frequency: cfg!(target_os = "linux"),
            memory_available: true,
            swap: true,
            filesystem_inodes: cfg!(target_os = "linux"),
            disk_io_counters: !disks.items.is_empty()
                || matches!(
                    disks.meta.status,
                    SectionStatus::Ok | SectionStatus::Partial
                ),
            network_speed: network
                .interfaces
                .iter()
                .any(|i| i.speed_bytes_per_second.is_some()),
            process_top: config.processes.enabled,
            process_io: false,
        };

        Ok(Snapshot {
            schema_version: "1.0".to_string(),
            snapshot_id: Uuid::new_v4(),
            sequence,
            collected_at: now,
            agent: AgentMeta {
                agent_id,
                instance_id,
                version: env!("CARGO_PKG_VERSION").to_string(),
                hostname: agent_hostname,
                os: std::env::consts::OS.to_string(),
                arch: std::env::consts::ARCH.to_string(),
                labels: config.agent.labels.clone(),
            },
            host: host_meta,
            collection: CollectionMeta {
                interval_seconds: config.collect.fast_interval_seconds,
                warmup,
                partial,
                capabilities,
                unsupported_reasons,
            },
            cpu,
            memory,
            filesystems,
            disks,
            network,
            load,
            processes,
            uptime: uptime_section,
            health,
            events: Vec::<EventItem>::new(),
        })
    }
}
