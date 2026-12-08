# Sprobe Stage 0：性能基线与口径裁决记录 v1.0

- **记录日期**：2026-12-08
- **基线版本**：Agent `v0.1.0` (`sprobe.exe` Release build) / Console `v1.0.0`

## 一、A0 性能与产物基线（优化前实测）

| 维度 | 实测平台 | 优化前基线 | 目标/预算 (A5/A6) |
| :--- | :--- | :--- | :--- |
| Release 二进制体积 | Windows x86_64 (`msvc`) | **5.73 MiB** | 轻量单二进制 |
| `--once --raw` 耗时 | Windows x86_64 | **50.4 ms** | ≤ 100 ms |
| `--once` (1s 采样窗口) 耗时 | Windows x86_64 | **1061.2 ms** | ~1000 ms + 采集开销 |
| 常驻稳态 WorkingSet (RSS, 5s 采样) | Windows x86_64 | **8.35 MiB** (Private 1.64 MiB) | **< 15 MiB** |
| 常驻 5s 累计 CPU 时间 | Windows x86_64 (1s interval) | **62.5 ms** | **< 0.5%** (10s interval) |
| Console 首屏 JS (gzip) | Vite 5.4.21 | **75.44 KiB** (242.20 kB raw) | **≤ 61 KiB gzip** (JS+CSS 总计) |
| Console 首屏 CSS (gzip) | Vite 5.4.21 | **6.52 KiB** (38.17 kB raw) | 纳入 ≤ 61 KiB 总预算 |
| Cargo 测试基线 | Windows x86_64 | **34 passed, 0 failed** | 全部通过 + 新增测试 |
| Clippy (`-D warnings`) | Windows x86_64 | **0 warnings** | 强制门禁（去除 `\|\| true`） |
| Console TypeCheck (`vue-tsc` + `tsc`) | Node 20+ | **0 errors** | 强制门禁（去除 `\|\| true`） |

> 注：Linux x86_64/aarch64 运行时基线由 GitHub Actions CI（`ubuntu-latest`）及后续容器化验证补充。

## 二、HD-A 口径冲突裁决表

| 冲突项 | USER_GUIDE (旧) | 后端规范 v1.3 / 代码 (`config/mod.rs`) | 最终裁决 | 同步动作 |
| :--- | :--- | :--- | :--- | :--- |
| WAL 容量 | 100 MiB | 96 MiB (`100663296`) | **96 MiB (`100663296`)** | 更新 `USER_GUIDE.md` 与 `ops/sprobe.toml` |
| WAL fsync 策略 | `every_sec` | `"batch"` (`always \| batch \| never`) | **`"batch"`** | 更新 `USER_GUIDE.md` |
| Prometheus 监听端口 | `9102` | `127.0.0.1:9101` | **`127.0.0.1:9101`** | 更新 `USER_GUIDE.md` 与 `ops/prometheus/` |
| 推送批量参数 | `5 / 5s` | `6 快照 / 1 MiB (1048576) / 30s` | **`6 / 1 MiB / 30s`**（硬上限 4 MiB） | Stage 2 实现组批，Stage 5 更新 `USER_GUIDE.md` |
| fast 采集间隔 | `5s` | `10s` | **`10s`** | 更新 `USER_GUIDE.md` |
| 进程 Top-N | `10` | `20` | **`20`** | 更新 `USER_GUIDE.md` 与 `ops/sprobe.toml` |
| 心跳间隔 | `10s` | `30s`（90s 在线窗口 = 3×心跳） | **`30s`** | 更新 `USER_GUIDE.md` |
| TOML 分节命名 | `[collect.processes]` / `[collect.network]` | `[processes]` / `[network]` / `[storage.wal]` | **以代码结构体为准** | 更新 `USER_GUIDE.md` 与 `ops/sprobe.toml` |
| Console 后端架构 (D09) | Functions+D1 与 `_worker.js` 并存 | `_worker.js` 零 KV 写 | **收敛至 `_worker.js`**，D1 移入 `console/legacy-functions/` 归档 | Stage 4 落地并补 `wrangler.toml` |
| Console 产物体积 | 61 KiB gzip | 实测 81.96 KiB gzip (JS 75.44 + CSS 6.52) | **以 ≤ 61 KiB gzip 为硬门限** | Stage 4 组件拆分、mock 动态加载与路由懒加载 |
