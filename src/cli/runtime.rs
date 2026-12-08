//! 运行时前置检查与跨平台单实例锁（退出码 3 / 4 / 5）

use crate::config::SprobeConfig;
use crate::exit_codes::EXIT_PREREQUISITE_FAILED;
#[cfg(not(windows))]
use crate::exit_codes::EXIT_UNSUPPORTED_PLATFORM;
use std::fs::{File, OpenOptions};
use std::path::Path;

#[derive(Debug)]
pub enum LockError {
    AlreadyRunning,
    Io(std::io::Error),
}

pub struct InstanceLock {
    _file: File,
}

impl InstanceLock {
    /// 获取进程级独占文件锁；若已有同目录实例运行则返回 `LockError::AlreadyRunning`
    pub fn acquire(dir: &Path) -> Result<Self, LockError> {
        std::fs::create_dir_all(dir).map_err(LockError::Io)?;
        let lock_path = dir.join("sprobe.lock");

        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            match OpenOptions::new()
                .create(true)
                .read(true)
                .write(true)
                .truncate(false)
                .share_mode(0)
                .open(&lock_path)
            {
                Ok(file) => Ok(Self { _file: file }),
                Err(e) => {
                    if e.raw_os_error() == Some(32)
                        || e.kind() == std::io::ErrorKind::PermissionDenied
                    {
                        Err(LockError::AlreadyRunning)
                    } else {
                        Err(LockError::Io(e))
                    }
                }
            }
        }

        #[cfg(unix)]
        {
            use std::os::unix::io::AsRawFd;
            let file = OpenOptions::new()
                .create(true)
                .read(true)
                .write(true)
                .truncate(false)
                .open(&lock_path)
                .map_err(LockError::Io)?;

            let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
            if rc != 0 {
                let err = std::io::Error::last_os_error();
                if err.raw_os_error() == Some(libc::EWOULDBLOCK) {
                    return Err(LockError::AlreadyRunning);
                }
                return Err(LockError::Io(err));
            }
            Ok(Self { _file: file })
        }

        #[cfg(not(any(windows, unix)))]
        {
            let file = OpenOptions::new()
                .create(true)
                .read(true)
                .write(true)
                .open(&lock_path)
                .map_err(LockError::Io)?;
            Ok(Self { _file: file })
        }
    }
}

/// 校验平台支持性与运行前置条件，失败时返回稳定退出码 4 或 5
pub fn check_runtime_prerequisites(config: &SprobeConfig) -> Result<(), (i32, String)> {
    #[cfg(target_os = "linux")]
    if !Path::new("/proc/stat").exists() {
        return Err((
            EXIT_UNSUPPORTED_PLATFORM,
            "当前运行环境缺少 /proc/stat，不支持 Linux 指标采集".to_string(),
        ));
    }

    #[cfg(not(any(windows, target_os = "linux")))]
    if std::env::var("SPROBE_ALLOW_FALLBACK").as_deref() != Ok("1") {
        return Err((
            EXIT_UNSUPPORTED_PLATFORM,
            format!(
                "当前操作系统 ({}) 尚未提供原生完整探针支持（可设置 SPROBE_ALLOW_FALLBACK=1 以测试占位模式运行）",
                std::env::consts::OS
            ),
        ));
    }

    if config.output.push.enabled
        && !config.output.push.token_file.is_empty()
        && !Path::new(&config.output.push.token_file).exists()
        && std::env::var("SPROBE_TOKEN").is_err()
    {
        return Err((
            EXIT_PREREQUISITE_FAILED,
            format!(
                "推送鉴权前置条件不满足: token_file ({}) 不存在且未设置 SPROBE_TOKEN 环境变量",
                config.output.push.token_file
            ),
        ));
    }

    let wal_dir = Path::new(&config.storage.wal.dir);
    if let Err(e) = std::fs::create_dir_all(wal_dir) {
        return Err((
            EXIT_PREREQUISITE_FAILED,
            format!("无法创建或访问 WAL 数据目录 ({}): {e}", wal_dir.display()),
        ));
    }

    Ok(())
}
