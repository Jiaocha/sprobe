# Sprobe QA 测试执行方案 (v1.0)

> 版本：v1.0  
> 适用范围：Sprobe Agent (Rust) + Console Web (Vue 3 / Pinia) + Zero-KV 边缘后端 (`console/public/_worker.js`) + 运维部署资产 (`ops/`)  
> 关联契约：[contract/sprobe_contract_v1_0.schema.json](../../contract/sprobe_contract_v1_0.schema.json) | 审计账本：[docs/audit/Sprobe_契约口径核对_v1.0.md](../audit/Sprobe_契约口径核对_v1.0.md) | 架构基线：[docs/audit/Sprobe_基线与裁决_v1.0.md](../audit/Sprobe_基线与裁决_v1.0.md)

---

## 1. 测试目标与验收标准

### 1.1 测试核心目标

1. **真实采集与契约严格对齐**：验证探针在 Linux（`/proc`、`/sys/block`、`/sys/class/net`）与 Windows（PDH、`GetIfTable2`、`IOCTL_DISK_PERFORMANCE`）环境下输出真实宿主指标；权限不足或不可采集项必须诚实标记 `Unsupported` 或 `Estimated`，严禁硬编码或序列造假。
2. **异常自愈与可靠性闭环**：验证断网、服务端 `4xx/5xx`、进程重复启动、WAL 坏段或磁盘超限场景下的 WAL 持久化、幂等重放、退避熔断、坏段隔离及规范退出码（`0/2/3/4/5`）。
3. **零 KV 成本与极限轻量化**：验证 Cloudflare 边缘端严格保持 **0 Workers KV 读写**（仅使用 `caches.default` 与热内存）；前端首屏入口资源严格控制在 **`<= 61 KiB gzip`**。
4. **权限隔离与用户体验**：验证访客公开视图（`?view=public`）与管理员完整视图（`?view=full`）脱敏边界；API 失败时严禁静默回退至演示假数据；演示模式仅显式开启后按需动态加载。

### 1.2 发布准出与 Go/No-Go 门禁标准

| 维度 | 验收指标 / 红线门禁 | 自动化检查入口 |
| :--- | :--- | :--- |
| **Rust 静态检查与测试** | `cargo fmt --all --check`、`cargo clippy --all-targets -- -D warnings`、`cargo test` **100% 通过、零警告** | `.github/workflows/ci.yml` (`rust-check`) |
| **前端类型与测试** | `npm run typecheck` 与 `console` 单元/契约测试 **100% 通过** | `console/package.json` + `.github/workflows/ci.yml` |
| **首屏包体积红线** | 入口 JS + CSS 压缩体积 **`<= 61 KiB gzip`** | `npm run check:size` |
| **零 KV 与默认配置对齐** | `SPROBE_KV` 引用数为 **0**，8/8 默认配置跨 Rust/Console/Ops/Docs 对齐 | `node scripts/check_defaults_and_audit.mjs` |
| **全链路 E2E 与重放** | 采集、HTTP `/metrics` `/healthz` `/readyz` `/status`、断网 WAL 重放（零空洞零重复）全过 | `scripts/verify_m2_e2e.mjs`、`verify_m3_e2e.mjs`、`verify_wal_replay_e2e.mjs`、`test_agent_daemon.mjs` |
| **浏览器 UAT 实测** | Console 零 JS 报错、零非预期 `4xx/5xx`；访客不能读写设置或越权查看 `full` 字段 | `wrangler pages dev ./dist` + 真实探针联调 |

---

## 2. 核心功能模块与业务边界

| 模块域 | 核心源码与配置 | 关键业务边界与异常边界 | 已有自动化载体 |
| :--- | :--- | :--- | :--- |
| **1. CLI 与配置校验** | `src/config/mod.rs`、`src/cli/runtime.rs`、`src/main.rs` | `--check-config` 失败退出码 `2`；同目录双实例锁退出码 `3`；前置条件失败退出码 `4`；平台不支持退出码 `5`；明文 `http://` 推送要求同时显式设置 `allow_insecure=true` 与 `tls_insecure_skip_verify=true`；`--once --no-state` 不修改 `state.json` | `tests/cli_test.rs`、`tests/contract_test.rs` |
| **2. 采集引擎与健康评估** | `src/collectors/{engine,load,network,fallback}.rs`、`src/health/mod.rs` | Windows 无特权 `PhysicalDriveN` 降级为 `Unsupported`；Windows EWMA 需 `>= 5` 样本收敛；网卡汇总排除 `docker*/veth*/br-*/cni*/tailscale*` 及从属接口并处理计数器归零；流量配额支持自定义 `warning_ratio` 与 90% 独立告警档位；`[network.latency]` 默认关闭 | `tests/linux_collector_test.rs`、`tests/network_feature_test.rs`、`tests/health_test.rs` |
| **3. WAL 与段文件隔离** | `src/wal/mod.rs` | 段校验标签为 `IEEE CRC32`；支持 O(1) `pending_count()` / `total_bytes()`；按 ack 水位与 `max_age_seconds` / `max_bytes` 清理淘汰；`acked_sequence.tmp` 原子重命名；损坏段移至 `quarantine/*.corrupt` | `tests/wal_test.rs` |
| **4. 推送管线与三通道调度** | `src/output/{push,pipeline}.rs`、`src/scheduler/mod.rs`、`src/http/mod.rs` | 攒批规则 `6 / 1 MiB / 30s` 与 `4 MiB` 硬上限；同 `batch_id` 幂等重试；解析 `Retry-After`、1→60s 指数退避、5 次/30s 熔断；`401/403` 鉴权锁存、`409` 冲突丢弃、`413` 拆批、`4xx` 隔离；`collect`/`push`/`heartbeat` 三通道通过 `sync_channel(64)` 解耦，WAL 锁不跨网络持有；HTTP 阻塞 `accept()` 与 `Condvar` 停机即醒 | `tests/push_test.rs`、`tests/scheduler_test.rs`、`tests/http_server_test.rs`、`tests/prometheus_test.rs` |
| **5. 边缘 Zero-KV 后端** | `console/public/_worker.js` | `view=public` 剥离敏感标签/主机名/盘符/接口与进程明细并附加 `physical_throughput`；`view=full` 与 `POST /api/settings` / `POST /api/alerts/test` 强制 Bearer 校验（401）；简写键拦截（422）；`ETag` 304；`batch_id` 幂等去重返回 `status: 'accepted'`；100% 零 `SPROBE_KV` | `console/tests/contract/` |
| **6. Console 前端与 UX** | `console/src/{api/client,stores/*,composables/*,pages/*,components/*}` | 10s 轮询在页面后台（`visibilitychange === 'hidden'`）自动暂停，切页通过 `AbortController` 取消在途请求；曲线缺口严格保持 `null`；API 异常显示显式错误横幅（不回退假数据）；访客/管理员视图平滑切换；375px 移动端表格横向滚动与深浅主题兼容 | `console/tests/unit/`、`console/tests/e2e/` |

---

## 3. 测试用例设计策略及优先级划分

### 3.1 设计方法
- **契约与边界值驱动**：围绕配置默认阈值（`80%` / `90%`、`90s` 在线窗口、`6 / 1 MiB / 4 MiB`、`61 KiB gzip`）覆盖正常态、临界值与越界值。
- **状态机与故障注入**：通过 `scripts/mock_ingest.mjs` 的 `X-Mock-Status: 400/401/403/409/413/429/500` 注入服务端异常，驱动推送状态机完成退避、熔断、拆批、隔离与锁存验证。
- **权限矩阵对比**：对 `/api/readonly/overview`、`/api/readonly/nodes/:id`、`/api/settings` 进行无令牌、错误令牌、有效令牌三态矩阵校验。

### 3.2 分级测试用例清单

| 优先级 | 用例编号 | 测试场景与输入 | 期望断言 | 自动化载体 |
| :--- | :--- | :--- | :--- | :--- |
| **P0** | `TC-AGT-001` | `sprobe --once --no-state` 单次采集 | 退出码 0，满足 Schema 校验，不创建/修改 `state.json` | `tests/cli_test.rs`、`contract_test.rs` |
| **P0** | `TC-AGT-002` | 同 `data_dir` 并发启动第二个 `sprobe` 守护进程 | 次进程退出码 `3`，主进程稳定运行 | `tests/cli_test.rs` |
| **P0** | `TC-WAL-001` | `Mock Ingest` 中断接收 `seq 1..4` 后恢复服务 | 恢复后连续收到 `seq 1..4`，零空洞、零重复、水位推进清理历史段 | `scripts/verify_wal_replay_e2e.mjs` |
| **P0** | `TC-PSH-001` | 推送响应 `401/403`、`409`、`413`、`429/500` | `401/403` 锁存停推；`409` 丢弃；`413` 拆批；`429/5xx` 指数退避与 5 次熔断 | `tests/push_test.rs` |
| **P0** | `TC-EDG-001` | 无令牌访问 `?view=full`、`POST /api/settings`、`POST /api/alerts/test` | 全部返回 HTTP `401`；`?view=public` 不含敏感字段且附带 `physical_throughput` | `console/tests/contract/worker_contract.test.ts` |
| **P0** | `TC-EDG-002` | 上报简写字段（如根节点 `usage_ratio` 或网卡 `rx`/`tx`）及重复 `batch_id` | 简写字段拦截返回 `422`；重复批次返回 `status: 'accepted'` 与 `duplicates` | `console/tests/contract/worker_contract.test.ts` |
| **P0** | `TC-AUD-001` | 扫描全仓库 KV 绑定、硬编码 mock 与 8 处默认配置口径 | `SPROBE_KV` 为 0，默认配置 8/8 对齐 | `scripts/check_defaults_and_audit.mjs` |
| **P1** | `TC-COL-001` | Linux `/proc` 模拟样本、虚拟网卡过滤与流量计数器归零 | 准确解析 CPU/Load/Disk，排除虚拟/从属接口，归零不产生负值 | `tests/linux_collector_test.rs`、`network_feature_test.rs` |
| **P1** | `TC-WAL-002` | WAL 目录存在损坏 CRC32 段文件时重启 | 坏段移至 `quarantine/*.corrupt`，正常段继续投递 | `tests/wal_test.rs` |
| **P1** | `TC-UI-001` | 节点详情历史滑窗 `useNodeHistory` 处理 `full` 接口与 `public` 投影及 `null` 缺口 | 优先汇总物理非从属网卡；缺失接口时读取 `physical_throughput`；`null` 不插 0 | `console/tests/unit/node_history.test.ts` |
| **P1** | `TC-UI-002` | API 返回 HTML SPA 回退或 `500/401` 时 `client.ts` 与 `auth.ts` 行为 | 抛出 `ApiError` 显式报错（含 `502 spa_fallback`）；`401` 时 `login` 返回 `false`；`logout` 清理存储 | `console/tests/unit/api_client_and_auth.test.ts` |
| **P1** | `TC-UI-003` | 页面切入后台（`hidden`）与显式开启/退出演示模式 | 后台停止 10s 轮询并按 `AbortController` 取消在途请求；退出演示立即恢复实时请求 | `console/tests/unit/polling_and_nodes.test.ts` + 浏览器 UAT |
| **P2** | `TC-OPS-001` | 前端首屏产物体积与 Release 二进制占用评估 | 入口 JS+CSS `<= 61 KiB gzip`；Agent Release 二进制 `~6 MiB` | `npm run check:size` |
| **P2** | `TC-UX-001` | 375px 移动端、深浅主题切换、弹窗 `Esc` 与空/错提示 | 无溢出遮挡，提示信息归位各自卡片，无控制台错误 | `wrangler pages dev` 浏览器巡检 |

---

## 4. 分阶段测试执行规范与风险应对

### 4.1 四阶段执行与关键检查点

1. **阶段一：开发自测（Local Pre-Commit）**
   - **执行命令**：
     ```powershell
     cargo fmt --all --check; cargo clippy --all-targets -- -D warnings; cargo test
     Set-Location console; npm run typecheck; npm test; npm run build; npm run check:size
     Set-Location ..; node scripts/check_defaults_and_audit.mjs
     ```
   - **关键检查点（CP-1）**：Rust 全部单元/集成测试通过，Console 单测与 Worker 契约测试通过，首屏体积 `<= 61 KiB gzip`。
2. **阶段二：CI 自动化门禁（GitHub Actions `ubuntu-latest`）**
   - **关键检查点（CP-2）**：`.github/workflows/ci.yml` 中 `rust-check` 与 `console-build` 双 Job 绿灯，完成 Linux 真实工具链编译与测试验证。
3. **阶段三：系统集成与故障注入（Release E2E）**
   - **执行命令**：
     ```powershell
     cargo build --release
     node scripts/verify_m2_e2e.mjs
     node scripts/verify_m3_e2e.mjs
     node scripts/verify_wal_replay_e2e.mjs
     node scripts/test_agent_daemon.mjs
     ```
   - **关键检查点（CP-3）**：验证 Release 二进制采集、WAL 断网续传与恢复后零空洞零重复。
4. **阶段四：本地全栈联调与线上灰度（UAT + Cloudflare Smoke）**
   - **关键检查点（CP-4）**：启动 `npx wrangler pages dev ./dist --ip 127.0.0.1 --port 8788` 与本地 `sprobe` 守护进程，核验总览卡片/表格、节点详情（公开/管理员双视图）、设置保存与演示模式隔离；部署线上后确认 Cloudflare 控制台 KV 读写为 `0`。

### 4.2 风险识别与应对措施

| 风险项 | 影响范围 | 应对策略 |
| :--- | :--- | :--- |
| **Windows 无法本地编译 Linux musl** | 本地缺少 `x86_64-linux-musl-gcc` 时无法离线交叉编译 | Windows 本地执行 Rust 全量单测（含 `/proc` 模拟解析）与 E2E，CI `ubuntu-latest` 执行原生 Linux 编译验证，发版包在 Linux 容器/虚机用 `ops/install.sh` 冒烟 |
| **本地 `caches.default` 与 Cloudflare 真实 POP 差异** | `_worker.js` 在本地 Node/Wrangler 下与真实边缘缓存逐出/多 POP 行为可能不同 | 本地契约测试覆盖全部 HTTP/JSON/权限协议边界；线上发版后通过真实探针连续推送 10 分钟观察 `ETag` 与多轮快照稳定性 |
| **长时运行内存或 WAL 句柄泄漏** | 短时间（10s~30s）E2E 难以暴露缓慢泄漏 | 版本发布前安排 30 分钟以上 5s 周期压测（含周期断网注入），观察 `/status` 与进程 RSS/WorkingSet 曲线平稳 |
| **打包体积回归突破 `61 KiB`** | 同步引入大型依赖或非按需导入 `mock/nodes.ts` | PR 门禁硬性执行 `npm run check:size`，弹窗与示例数据保持异步/动态加载 |

---

## 5. 缺陷管理与回归验证流程

### 5.1 严重度分级与处置时限
- **Blocker（P0）**：出现任意 Workers KV 写调用、访客越权访问 `full` 数据或修改配置、假数据静默回退、WAL 丢数据或探针死锁崩溃、CI 门禁失效。**要求：立即阻塞合入，24 小时内解决。**
- **Critical（P1）**：`401/409/413/429` 故障状态机死循环、断网重放丢序或重复、核心页面报错白屏、指标计算严重失真。**要求：当前版本周期内清零。**
- **Major（P2）**：局部视图字段显示为 `—` 或提示位置错位、特定分辨率布局错乱。**要求：发版前修复并回归。**
- **Minor（P3）**：文案细节、轻微样式对齐问题。**要求：排入下个微调迭代。**

### 5.2 缺陷流转与精准回归规范
1. **闭环流转**：`New（附配置、日志、复现步序与截图） -> Triaged -> Fixing -> Ready for QA -> Verified -> Closed`。所有 P0/P1 缺陷关闭前必须补充至少 1 条自动化回归测试。
2. **变更影响面回归矩阵**：
   - **改动 `console/src/` 或 `_worker.js`**：必跑 `npm run typecheck && npm test && npm run build && npm run check:size` + 浏览器冒烟。
   - **改动 `src/` Rust 代码**：必跑 `fmt + clippy + cargo test` + `cargo build --release` + 4 个 Node E2E 脚本。
   - **改动 `contract/` 或默认配置**：必跑 Rust/Console 全量测试 + `node scripts/check_defaults_and_audit.mjs`。

---

## 6. 质量评估指标体系

| 维度 | 指标名称 | 度量方式 | 发布达标红线 |
| :--- | :--- | :--- | :--- |
| **覆盖率** | P0/P1 自动化门禁覆盖率 | Rust + Console 单元/契约 + Node E2E | **P0 100% 自动化拦截** |
| **工程健康** | 静态检查零警告率 | `clippy -D warnings` + `vue-tsc` | **100% 无警告通过** |
| **交付性能** | Console 首屏 gzip 体积 | `console/scripts/check_size.mjs` | **`<= 61.0 KiB gzip`** |
| **运行开销** | Agent 二进制与资源占用 | Release 大小 + Windows/Linux 实测 | 二进制 `~6 MiB`，稳定期 CPU `< 5%` |
| **可靠性** | WAL 断网重放完整率 | `verify_wal_replay_e2e.mjs` | **100%（零空洞、零重复）** |
| **成本控制** | Workers KV 日操作数 | 审计脚本 + Cloudflare 用量面板 | **0 reads / 0 writes** |
| **线上稳定性** | 逃逸 Blocker/Critical 缺陷 | 发布后巡检统计 | **0 个** |
