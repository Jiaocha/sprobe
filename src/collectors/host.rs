//! 主机元信息 (HostMeta) 采集

use crate::snapshot::HostMeta;
use chrono::{DateTime, Utc};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, UdpSocket};

fn is_usable_host_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            !v4.is_loopback() && !v4.is_unspecified() && !v4.is_link_local() && !v4.is_multicast()
        }
        IpAddr::V6(v6) => {
            let seg0 = v6.segments()[0];
            let is_link_local = (seg0 & 0xffc0) == 0xfe80;
            !v6.is_loopback() && !v6.is_unspecified() && !is_link_local && !v6.is_multicast()
        }
    }
}

fn push_unique_ip(list: &mut Vec<String>, ip: IpAddr) {
    if !is_usable_host_ip(ip) {
        return;
    }
    let s = ip.to_string();
    if !list.contains(&s) && list.len() < 8 {
        list.push(s);
    }
}

/// 解析 Linux `/proc/net/fib_trie` 中的本地主机 `/32 host LOCAL` IPv4 地址
pub fn parse_proc_net_fib_trie(content: &str) -> Vec<String> {
    let mut ips = Vec::new();
    let mut prev_candidate: Option<Ipv4Addr> = None;

    for raw_line in content.lines() {
        let line = raw_line.trim();
        if let Some(rest) = line.strip_prefix("|-- ") {
            prev_candidate = rest.trim().parse::<Ipv4Addr>().ok();
            continue;
        }
        if line.contains("/32 host LOCAL")
            && let Some(v4) = prev_candidate.take()
        {
            push_unique_ip(&mut ips, IpAddr::V4(v4));
        } else if !line.starts_with("/32 ") {
            prev_candidate = None;
        }
    }
    ips
}

/// 解析 Linux `/proc/net/if_inet6` 中的全局/私网 IPv6 地址（忽略环回与 link-local）
pub fn parse_proc_if_inet6(content: &str) -> Vec<String> {
    let mut ips = Vec::new();
    for line in content.lines() {
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.is_empty() || parts[0].len() != 32 {
            continue;
        }
        let hex = parts[0];
        let mut octets = [0u8; 16];
        let mut ok = true;
        for (idx, chunk) in hex.as_bytes().chunks_exact(2).enumerate() {
            if let Ok(s) = std::str::from_utf8(chunk)
                && let Ok(val) = u8::from_str_radix(s, 16)
            {
                octets[idx] = val;
            } else {
                ok = false;
                break;
            }
        }
        if ok {
            push_unique_ip(&mut ips, IpAddr::V6(Ipv6Addr::from(octets)));
        }
    }
    ips
}

/// 采集宿主机非回环 IP（优先路由出站默认网卡 IP，补充 Linux procfs 网卡地址）
pub fn collect_host_ip_addresses() -> Vec<String> {
    let mut ips = Vec::new();

    if let Ok(sock) = UdpSocket::bind("0.0.0.0:0")
        && sock.connect("1.1.1.1:80").is_ok()
        && let Ok(local) = sock.local_addr()
    {
        push_unique_ip(&mut ips, local.ip());
    }

    if let Ok(sock6) = UdpSocket::bind("[::]:0")
        && sock6.connect("[2606:4700:4700::1111]:80").is_ok()
        && let Ok(local) = sock6.local_addr()
    {
        push_unique_ip(&mut ips, local.ip());
    }

    #[cfg(target_os = "linux")]
    {
        if let Ok(fib) = std::fs::read_to_string("/proc/net/fib_trie") {
            for ip_str in parse_proc_net_fib_trie(&fib) {
                if !ips.contains(&ip_str) && ips.len() < 8 {
                    ips.push(ip_str);
                }
            }
        }
        if let Ok(inet6) = std::fs::read_to_string("/proc/net/if_inet6") {
            for ip_str in parse_proc_if_inet6(&inet6) {
                if !ips.contains(&ip_str) && ips.len() < 8 {
                    ips.push(ip_str);
                }
            }
        }
    }

    ips
}

/// 采集当前宿主机元信息
pub fn collect_host_meta(boot_time: DateTime<Utc>) -> HostMeta {
    let hostname = match std::env::var("COMPUTERNAME") {
        Ok(h) => h,
        Err(_) => std::env::var("HOSTNAME").unwrap_or_else(|_| "localhost".to_string()),
    };

    #[cfg(windows)]
    let (os_name, kernel) = { ("Windows".to_string(), "NT".to_string()) };

    #[cfg(target_os = "linux")]
    let (os_name, kernel) = {
        let os_str = std::fs::read_to_string("/etc/os-release")
            .ok()
            .and_then(|c| {
                for line in c.lines() {
                    if let Some(val) = line.strip_prefix("PRETTY_NAME=") {
                        return Some(val.trim_matches('"').to_string());
                    }
                }
                None
            })
            .unwrap_or_else(|| "Linux".to_string());

        let kernel_str = std::fs::read_to_string("/proc/sys/kernel/osrelease")
            .map(|s| s.trim().to_string())
            .unwrap_or_else(|_| "unknown".to_string());

        (os_str, kernel_str)
    };

    #[cfg(not(any(windows, target_os = "linux")))]
    let (os_name, kernel) = (std::env::consts::OS.to_string(), "unknown".to_string());

    HostMeta {
        hostname,
        os_name,
        kernel,
        architecture: std::env::consts::ARCH.to_string(),
        virtualization: None,
        cpu_model: None,
        boot_time,
        ip_addresses: collect_host_ip_addresses(),
    }
}
