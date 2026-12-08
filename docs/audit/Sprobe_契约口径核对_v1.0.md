# Sprobe 契约 · 配置 · 指标口径核对账本 v1.0

核对日期：2026-12-04
基线文档：`docs/backend/rust_v1_3.md`、`docs/frontend/sprobe_v1_2.md`、`contract/sprobe_contract_v1_0.schema.json`、`docs/plan/Sprobe_任务拆解_v1.0.md`
代码基线：`src/`（Rust Agent）、`console/`（Vue 3 + Pages Functions + D1）

## 结论

1. 契约层最大的问题不是字段名，而是**载荷校验缺失**：`contract/sprobe_contract_v1_0.schema.json` 中 memory/filesystems/disks/network/load/processes/uptime 六段原本只是裸 `$ref: SectionMeta`，除元数据外任何字段都能通过校验——A-02/A-03 的字段口径事实上无人守护。已补齐载荷约束并加 6 条回归测试。
2. Console 只读 API 与文档 6.1–6.4 **形状不一致**（裸数组 vs 信封、缺 `summary`、缺 `online` 口径、缺 `agent_runtime`、单机详情与 history 端点根本不存在）。已按文档重建。
3. Agent 侧两处与文档直接冲突已修：`cpu.cores` 空数组被 `skip_serializing_if` 吞掉；推送请求缺 `X-Sprobe-*` 四个头。
4. **实现缺口仍存在**（组批/WAL 重放/退避熔断），本账本只做口径核对与契约层修复，缺口按 backlog 记录，不伪称已完成。

## 一、契约与字段口径（A-02 / A-03）

| 项 | 文档依据 | 改前状态 | 处置 | 验证 |
|---|---|---|---|---|
| `unsupported_reasons` 可选性 | rust_v1_3.md:2238「仅当值为 false 时出现」 | schema 把它列入 `collection.required`，与文档相反；Agent `src/snapshot/mod.rs:94-102` 用 `skip_serializing_if` 省略，符合文档 | 从 `collection.required` 移除该键 | `test_collection_unsupported_reasons_optional` |
| `cpu.cores` 必填 | sprobe_v1_2.md:471 示例 `"cores": []` | schema `cpu.required` 含 cores，但 Agent `src/snapshot/mod.rs:145-146` 带 `skip_serializing_if = "Vec::is_empty"` → 空时丢键，两侧互斥 | Agent 改为 `#[serde(default)]`，恒序列化 | `test_empty_cpu_cores_is_valid`、`test_rust_model_serializes_empty_cores` |
| `cpu.total` 载荷 | sprobe_v1_2.md 单机详情示例 12 键 | schema 仅 `{"type":"object"}`，任意键通过 | 补 required 12 键 + 比例 0..1 / 累计 ≥0 | `test_cpu_total_payload_required_is_enforced` |
| `cpu.cores[]` 载荷 | rust_v1_3.md 4028 行变更说明「补齐 frequency_hertz」 | required 只有 cpu/usage_ratio/idle_ratio | 扩到 14 键（含 `frequency_hertz`） | 契约测试全绿 |
| 六段载荷（memory/filesystems/disks/network/load/processes/uptime） | rust_v1_3.md:923 标签上限；sprobe_v1_2.md 6.2/6.3 示例 | 全部裸 `$ref: SectionMeta` | 改 `allOf[SectionMeta, 载荷约束]`：memory 14 键、filesystems truncated+items 18 键、disks truncated+items 16 键、network truncated+interfaces 19 键、load 7 键、processes 10 键、uptime 4 键 | `test_memory_payload_required_is_enforced`、`test_golden_snapshot_contract` |
| 网络错误/丢包字段名 | A-03 禁写项 | Agent 已用 `receive_errors_total`/`transmit_errors_total`/`receive_dropped_total`/`transmit_dropped_total`（`src/snapshot/mod.rs:228-248`），schema 未约束 | schema 列为 required，且入口侧拒绝简写 `errors`/`dropped`/`rx`/`tx` | `test_network_interface_errors_total_required` |
| `health.checks[]` / `events[]` | rust_v1_3.md 6.12 结构；A-03「push_auth_failed 从 checks 按 id 查找」 | 只约束 status/status_code/since；checks 为 `object[]` | checks required id/status/severity/message/since；events required event_id(uuid)/type/severity/occurred_at/details；`health.push_auth_failed` 列入禁写项 | 契约测试全绿 |
| 缺失语义（禁 0 伪造） | A-02 | Rust 侧以 `Option` + `skip_serializing_if` 表达缺失；Console `_lib/history.ts` 缺失列保持 `null` 不补 0 | 保持；history 明确不插值 | 代码审查 + `loadHistory` 实现 |
| `IngestSuccessResponse.rejected[]` | schema:625-645 required `sequence/code/message` | `console/src/types/contract.ts:316-319` 写成 `{sequence, reason}` | 改为 `{sequence, code, message, retryable?}` | `vue-tsc -b` 通过 |
| 简写路径入口拦截 | A-03 | 无任何运行时拦截 | `console/functions/api/v1/ingest.ts` 新增 `findForbiddenShorthand()`：`cpu.iowait_ratio`/`usage_ratio` 等、`network.interfaces[].errors`/`dropped`/`rx`/`tx`、`health.push_auth_failed` → 422 `validation_failed` | `tsc -p tsconfig.functions.json` 通过 |

## 二、配置、CLI、上报与阈值基线（A-04 / B-01–D-03）

| 项 | 文档依据 | 现状 | 结论 |
|---|---|---|---|
| 退出码 0–5 | A-04 | `src/exit_codes.rs:5-10` 六个码齐全；`--check-config`/`--once`/`--diagnose`/`--version` 均实现（`src/main.rs:20/30/54`） | 口径一致 |
| 0/2/1 分派 | A-04 | `src/main.rs` 多处 `ExitCode::from(EXIT_CONFIG_ERROR / EXIT_RUNTIME_ERROR / EXIT_SUCCESS)` | 口径一致 |
| 退出码 3/4/5 分派 | A-04 | 常量已定义，但全仓未见 `EXIT_ALREADY_RUNNING`/`EXIT_PREREQUISITE_FAILED`/`EXIT_UNSUPPORTED_PLATFORM` 的返回点（`src/main.rs` 仅 import） | **偏离**：单实例锁、前置条件、平台检查路径未接退出码 |
| 批次默认值 6 / 1 MiB / 30s | rust_v1_3.md:601、2493、2753 | `src/config/mod.rs:600-605` = 6 / 1048576，上限 4 MiB 未编码 | 默认值一致；上限未实现 |
| 形态 B 批次上限 3 / 256 KiB | sprobe_v1_2.md:724 | Console `ingest.ts` `MAX_SNAPSHOTS=100`、`MAX_BODY_BYTES=4MiB`（文档 724 也说 4 MiB 硬上限）；建议 3/256 KiB 未在 Console 侧体现 | **偏离**：建议值未落，硬上限对齐 4 MiB |
| 请求级幂等头 | rust_v1_3.md:29、679、2089 | Agent `src/output/push.rs` 原缺全部 `X-Sprobe-*`；Console 原只读 body `batch_id` | 已修：Agent 发 4 个头；Console 优先 header 并校验与 body 一致 |
| WAL 96 MiB / 1 小时 | rust_v1_3.md:2514、3031 | `src/wal/mod.rs:45-49` `open(dir, max_bytes, fsync_mode)` 无 `max_age` 参数；config 有 `max_age_seconds` 未接入 | **实现缺口**（见 backlog） |
| 401/403 锁存 + 退避 1/2/4/8/16/60s + 5 次熔断 30s | rust_v1_3.md:693 | `src/main.rs:695-751` 单快照即时推送；401/403 仅置 `last_push_auth_failed`；全仓无 backoff/circuit 实现 | **实现缺口**（见 backlog） |
| `fsync=batch` 断电窗口 ≤1 批 | B-01 | WAL 具备 sync/ack watermark API，未与批量发送联动 | **实现缺口** |

## 三、前端与只读 API 口径（G-01–G-11）

| 端点/字段 | 文档依据 | 改前状态 | 处置 | 验证 |
|---|---|---|---|---|
| `GET /api/readonly/overview` 形状 | sprobe_v1_2.md:392-396 | 返回**裸数组**（`functions/api/readonly/overview.ts:12-25`），无 `summary`/`generated_at` | 改为 `{schema_version,generated_at,view,summary,nodes,next_cursor}`；前端 `Overview.vue` 兼容新旧两种 | `vue-tsc -b` + `vite build` 通过 |
| `labels` 白名单 | 同上 4.2「公开视图只给 env/role/region/display_name」 | 全量返回 | `_lib/shape.ts:filterLabels` 白名单 | 代码审查 |
| `display_name` 规则 | 同上「优先 labels.display_name，否则短 ID，不默认返回 hostname」 | 直接返回 DB hostname | `displayNameFor()`：`node-` + 短 ID；完整 hostname 仅进 full 视图 `console.hostname` | 代码审查 |
| `online` 口径 | 同上「now - max(last_push_at,last_heartbeat_at) <= 90s」 | `now - last_seen < 90_000` | `isOnline()` 按 max(push, heartbeat) | 代码审查 |
| `summary.alerts` | 同上「只统计在线节点」 | 不存在 | 按在线节点统计 cpu/memory/disk 告警数 | `tsc` 通过 |
| 网络吞吐仅 physical | sprobe_v1_2.md:599-601 | `snap.network.interfaces[0]`（可能是 veth/bond） | `physicalThroughput()`：`class === 'physical' && !master` 汇总，无则 `null` | 代码审查 |
| `GET /nodes/{agent_id}` | 6.3（398-546） | **不存在**（仅 `.gitkeep`） | 新建：`resolveView` 三态（public 需 `PUBLIC_DETAIL=true` 否则 403 `public_detail_disabled`；full 需认证）、无快照 503、`agent_runtime` + `snapshot` | `tsc` 通过 |
| 公开详情脱敏 | 6.3 白名单 | 不存在 | `publicSnapshotProjection()`：去 hostname/kernel/processes/mountpoint/接口名/PID | 代码审查 |
| `GET /nodes/{agent_id}/history` | 6.4（548-601） | **不存在** | 新建：仅认证可达（public 模式 403）、`window`/`step` 白名单、只查 `metrics_1m`、缺失点 `null`、`network_aggregation: 'physical_only'` | `tsc` 通过 |
| 缓存头矩阵 | 6.1（335-340） | overview 固定 `public, max-age=15, swr=15` | `_lib/http.ts:cacheHeaders`：overview public s-maxage=10 swr=30；detail/full `private,no-store`；history `private,max-age=15`；均带 `Vary: Authorization, Cf-Access-Jwt-Assertion` | 代码审查 |
| ETag | 6.1 | 无 | overview 生成 `W/"ov-<末页collected_at+页长+view>"`，命中 `If-None-Match` 返 304（同代数据稳定，原先用时间戳会导致 304 永不命中） | 代码审查 |
| `metrics_1m` 速率列 | 6.4「服务端写 metrics_1m 时汇总 physical」 | `ingest.ts` 只写 11 列，`receive/transmit_bytes_per_second` 从不落库 | ingest 写入时用 `physicalThroughput()` 补齐 | 代码审查 |
| `latest` 旧快照覆盖 | A-02 幂等语义 | 无条件 `ON CONFLICT DO UPDATE`，乱序可回退数据 | upsert 加 `WHERE excluded.collected_at > snapshots_latest.collected_at` | 代码审查 |
| Heartbeat 落库 | 6.12.1 | `UPDATE ... WHERE agent_id=?` 无 upsert，首次心跳失效 | 改 `INSERT ... ON CONFLICT DO UPDATE`，心跳先到也能建占位行 | 代码审查 |
| 前端私有 401 跳转 | G-01 | `NodeDetail.vue:136` 只 fetch 不处理状态 | 401 → `/login?redirect=`；403 → 提示「未开启完整详情」并回落本地数据 | `vue-tsc` 通过 |
| 前端未实现端点 | — | `Settings.vue:46` `/api/settings`、`:72` `/api/alerts/test`、`utils/auth.ts:68` `/api/auth/verify` 均无 Functions | 记录为 backlog（Demo 依赖本地存储，不阻塞只读链路） | 代码审查 |

## 四、HD-01–HD-06 固化状态

| 决策 | 状态 | 证据 |
|---|---|---|
| HD-01 后端只做 Agent | 已固化 | `src/` 无 HTTP server 端存储代码；Console 独立目录 |
| HD-02 Pages Functions + D1 | 已固化（配置待落） | `console/package.json` 含 `wrangler`、`pages:dev`；`console/migrations/0001_init.sql` 五表；**`wrangler.toml` 仍缺** |
| HD-03 前端框架 | 已确认 **Vue 3** | `console/package.json` vue ^3.5.12 / vue-router / pinia；`README.md:7` 徽章声明；任务拆解 HD-03 行已补「已确认 Vue 3」 |
| HD-04 认证与 TLS | 已固化 | Console：`Cf-Access-Jwt-Assertion`（含 `ACCESS_AUD` 校验）或 Bearer `READONLY_TOKEN`；Agent：Bearer + rustls |
| HD-05 公开范围 | 已固化 | 新建 `[agent_id].ts` 用 `PUBLIC_DETAIL` 默认关闭；overview 默认脱敏 |
| HD-06 平台承诺 | 已固化（文档层） | rust_v1_3.md 平台矩阵；无代码冲突 |

## 五、验证记录

```
$ cargo test --quiet
test result: ok. 2 passed   (cli/args)
test result: ok. 13 passed  (contract_test)
test result: ok. 1 passed   (golden/mock ingest)
...
合计 34 passed; 0 failed

$ node node_modules/typescript/bin/tsc -p tsconfig.functions.json --noEmit
(无输出 = 0 error)

$ npm run build      # vue-tsc -b && vite build
✓ 1582 modules transformed
dist/assets/index-*.js  242.20 kB │ gzip: 75.44 kB
✓ built in 2.48s
```

新增契约测试（`tests/contract_test.rs`）：`test_collection_unsupported_reasons_optional`、`test_empty_cpu_cores_is_valid`、`test_rust_model_serializes_empty_cores`、`test_memory_payload_required_is_enforced`、`test_cpu_total_payload_required_is_enforced`、`test_network_interface_errors_total_required`。

新增构建校验入口：`console/tsconfig.functions.json` + `npm run typecheck:functions` / `npm run typecheck`（此前 `console/tsconfig.json` 的 `include` 只有 `src/**`，`functions/` 完全不在类型检查范围内）。

## 六、Backlog（2026-12-08 优化迭代销项记录）

| # | 缺口 | 证据 | 销项状态 |
|---|---|---|---|
| 1 | 组批（6 快照 / 1 MiB / 30s） | `src/output/pipeline.rs` `PushPipeline` 已实现条数/字节/flush 定时与 4 MiB 硬上限 | **已销项** |
| 2 | WAL 待发重放与真实计数 | `src/wal/mod.rs` 真实 `pending_count()` + `recover_and_quarantine()` + 幂等回放闭环 + `verify_wal_replay_e2e.mjs` | **已销项** |
| 3 | 退避与熔断 | `PushPipeline` 实现 1→60s 指数退避、5 连败开启 30s 熔断、401/403 锁存、409 跳过、4xx 隔离 | **已销项** |
| 4 | WAL `max_age` | `WalManager::open_with_max_age` 已接入配置并在 `enforce_quota` 执行过期淘汰 | **已销项** |
| 5 | 退出码 3/4/5 返回点 | `src/cli/runtime.rs` 实现单实例独占锁（码 3）、前置校验（码 4）、平台支持检查（码 5） | **已销项** |
| 6 | `wrangler.toml` 与单后端收敛 | 新增 `console/wrangler.toml`，D1 归档至 `console/legacy-functions/`，`_worker.js` 升级对齐契约信封 | **已销项** |
| 7 | `/api/settings`、`/api/alerts/test`、`/api/auth/verify` | 已统一由 `console/public/_worker.js` 零 KV 模式承载实现 | **已销项** |
| 8 | 公开模式详情渲染与体积门限 | `NodeDetail.vue` 支持 `public` 脱敏降级、错误态显式化、mock 动态隔离，首屏打包降至 `60.09 KiB gzip` (≤61 KiB) | **已销项** |

## 七、文档间口径澄清

- **批次上限**：`rust_v1_3.md:601/2493` 写 6 / 1 MiB / 30s、单批 ≤100；`sprobe_v1_2.md:724` 对形态 B 建议 3 / 256 KiB 并给 4 MiB 硬上限。结论：Agent 默认值按后端文档，Console 硬上限按 4 MiB，**3/256 KiB 是部署建议值而非契约**，两文档不冲突，需在部署说明中标注。
- **`unsupported_reasons` 必填性**：schema 与 `rust_v1_3.md:2238` 冲突，以文档为准（仅 false 时出现），schema 已修。
- **`cpu.cores` 空值**：`rust_v1_3.md:1100`（>512 核截断置 `truncated=true`）与 `sprobe_v1_2.md:471`（`cores: []`）共同要求「空也必须是数组」，故 Agent 侧不能省键。
