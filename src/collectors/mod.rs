pub mod engine;
pub mod host;
pub mod linux;
pub mod load;
pub mod network;
pub mod uptime;

#[cfg(windows)]
pub mod windows;

pub use engine::{
    HostCollector, load_or_create_agent_id, load_state_sequence, save_state_sequence,
};
pub use host::collect_host_meta;
pub use load::LoadCollector;
pub use uptime::UptimeCollector;

#[cfg(windows)]
pub use windows::*;

#[cfg(target_os = "linux")]
pub use linux::*;

#[cfg(not(any(windows, target_os = "linux")))]
pub mod fallback;

#[cfg(not(any(windows, target_os = "linux")))]
pub use fallback::*;
