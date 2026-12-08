# Sprobe 问题优化与前端重构详细计划 v1.0

- **编制日期**：2026-12-08
- **适用版本**：Agent v0.1.x（Rust）/ Console v1.2 规范 / 契约 v1.0
- **文档性质**：问题诊断 + 重构设计 + 分阶段实施路线图（供评审后排期执行）
- **依据材料**：`docs/backend/rust_v1_3.md`、`docs/frontend/sprobe_v1_2.md`、`docs/USER_GUIDE.md`、`contract/sprobe_contract_v1_0.schema.json`、`docs/audit/Sprobe_契约口径核对_v1.0.md`、全量源码静态审读（2026-12-08）

---

## 1. 执行摘要

Sprobe 的文档与契约体系成熟度显著高于代码实现进度：**采集 → 展示链路已通，但可靠性机制（重试/回放/熔断）未闭环，常驻模式存在模拟数据，前端存在两套后端并存与硬编码演示数据**。本计划将问题收敛为 5 类 21 项，按"数据可信 → 链路可靠 → 调度合规 → 前端重构 → 口径统一"的依赖顺序分五个阶段推进，每阶段设硬性验收门（Gate），契约（JSON Schema）保持单一事实之源地位，前后端通过契约测试双向锁定。

**总体目标**：在不牺牲"轻量（内存 <15 MiB、CPU <0.5%）与零成本边缘架构"两大核心卖点的前提下，补齐可靠性闭环、消除全部模拟数据、将前端收敛为单一可维护架构并将产物体积压回 ≤61 KiB gzip。

---

## 2. 问题诊断与性能瓶颈分析

### 2.1 问题清单（按严重度排序）

严重度定义：**P0** = 影响数据可信/丢数据；**P1** = 功能宣称未兑现/架构债；**P2** = 文案/加固/体验瑕疵。

| # | 严重度 | 问题 | 证据位置 | 影响 |
|---|--------|------|----------|------|
| D01 | P0 | 常驻模式月流量用模拟值 `sequence × 10 MiB` | `src/main.rs:616` | 月结配额告警（核心卖点）建立在假数据上，可能误报/漏报超额 |
| D02 | P0 | 常驻模式 load 硬编码 0.5，disks 与 network.interfaces 恒空 | `src/main.rs` 常驻分支 | 负载、磁盘 I/O、网卡细分展示全部失真 |
| D03 | P0 | WAL 断网回放未闭环：`recover_snapshots` 结果只打印不重发；`pending_count()` 恒 0 存根 | `src/wal/mod.rs:174,178` | 断网数据实际丢失，与"零数据丢失"宣称直接矛盾；WAL 积压健康检查（>1000）因存根永远不触发 |
| D04 | P0 | Push 无重试/退避/熔断，网络抖动即丢批 | `src/output/push.rs`（无 retry/backoff 逻辑） | 弱网 VPS（目标场景）上报成功率不可保障 |
| D05 | P1 | batch 配置未生效，每轮仅推 1 条快照 | `src/output/push.rs:145` 调用侧 | 请求数放大 N 倍，加剧边缘请求配额与延迟 |
| D06 | P1 | scheduler 模块（CAS 防重入）未被 main 使用；实际单线程 while 循环，推送阻塞内联拖慢采集节拍；独立心跳线程未落地 | `src/main.rs` vs `src/scheduler/mod.rs` | 慢推送（超时 10s）会拉长采集间隔，心跳被采集阻塞连带失真，在线判定（90s 窗口）误判离线 |
| D07 | P1 | `--once` 每次随机 agent_id；`--no-state` 未实现 | `src/cli/`、`src/main.rs` | 单次诊断与常驻实例身份不一致，服务端幂等去重失效 |
| D08 | P1 | "骨干网延迟探测"无后端实现；前端延迟矩阵为硬编码演示值 | `src/collectors/network.rs`（仅 CycleTrafficManager）；`console/src/pages/NodeDetail.vue:902` 起 | README 核心特性之一完全未兑现，演示数据混入真实视图误导用户 |
| D09 | P1 | 前端两套后端并存：Pages Functions + D1 版与实际部署的 `_worker.js`（零 KV 写）版 | `console/functions/` vs `console/public/_worker.js` | 双份鉴权/ingest 逻辑漂移，D1 版产生隐性成本与配额，维护成本翻倍 |
| D10 | P1 | 前端失败静默回退 mock：API 失败/401/403 时展示假节点且无显著标识 | `console/src/pages/NodeDetail.vue:150-173`、Overview 同模式 | 用户可能把演示数据当真实监控数据做运维决策 |
| D11 | P1 | 状态管理名存实亡：Pinia 已注册未建 store，状态散落于 ref + localStorage/sessionStorage | `console/src/main.ts:8` 及各页面 | 轮询、鉴权、节点缓存逻辑重复实现，重构成本高 |
| D12 | P1 | 文档口径冲突：WAL 100 vs 96 MiB、fsync every_sec vs batch、Prometheus 端口 9102 vs 9101、批 5/5s vs 6快照/1MiB/30s、fast 5 vs 10s、Top 10 vs 20、心跳 10 vs 30s | `docs/USER_GUIDE.md` vs `docs/backend/rust_v1_3.md` | 用户按手册配置与程序实际行为不符，排障困难 |
| D13 | P1 | 健康引擎缺 90% 流量水位独立档；`warning_ratio` 配置项未被读取 | `src/health/mod.rs` | 宣称的 80%/90% 双水位只有 80% 生效，配置静默失效 |
| D14 | P1 | 前端产物实测 ~75.44 KiB gzip，超宣称 61 KiB | 审计文档实测；README 徽章 | 体积宣称失真，且反映无体积预算约束机制 |
| D15 | P2 | CRC 文案误写 CRC32C，实为 IEEE CRC32（crc32fast） | `src/wal/mod.rs:20` | 排障误导；若未来按 CRC32C 换实现会破坏旧段兼容 |
| D16 | P2 | fallback 采集器返回固定假数据（CPU 5%、8GiB）却标 `status=ok` | `src/collectors/fallback.rs` | 非 Linux/Win 平台用户被假数据误导，违反契约 quality 语义 |
| D17 | P2 | Systemd 单元无 ProtectSystem 等沙箱加固；退出码定义 0~5 实际仅用 0/1/2 | `ops/systemd/sprobe.service`、`src/exit_codes.rs` | 与后端规范"安全加固"要求不符；运维脚本无法区分故障类别 |
| D18 | P2 | CI 前端 type-check/lint 为 `\|\| true` 软失败 | `.github/workflows/ci.yml` | 类型错误可带病合入，重构期风险放大 |
| D19 | P2 | `ops/windows`、`ops/docker`、`ops/prometheus` 仅 .gitkeep 占位 | `ops/` | USER_GUIDE 宣称的部署方式缺配套资产 |
| D20 | P2 | 双处忙轮询空转（HTTP 50ms 轮询、主循环 200ms 分片） | `src/http/mod.rs`、`src/main.rs` | 空闲 CPU 占用高于必要水平，侵蚀 "<0.5% CPU" 余量 |
| D21 | P2 | 审计 backlog 未修：组批、WAL 重放、退避熔断、max_age、退出码、wrangler.toml | `docs/audit/Sprobe_契约口径核对_v1.0.md` | 与 D03–D05、D17 重叠，纳入统一销项 |

### 2.2 性能瓶颈定性分析

> 以下为基于代码结构的定性判断（非实测数据），量化基线需在阶段 0 建立（见 §8 验收标准 A0）。

1. **单线程串行放大尾延迟**：采集、健康判定、gzip、HTTPS 推送在同一循环内串行。一次推送超时（10s）即让该轮采集间隔从目标 10s 恶化为 ~20s，且心跳同循环判时被连带推迟——这是"在线判定误判"的结构性根因，比任何采集算法优化都优先。
2. **每轮单条推送浪费请求配额**：契约允许批 ≤100 快照 / 硬上限 4MiB，当前实现批恒为 1。按 fast 10s 估算，单节点日请求 ~8640 次；批 6 快照可降至 ~1440 次，对 Cloudflare 免费额度与边缘热内存命中率均有数量级改善。
3. **忙轮询空转**：HTTP 50ms accept 轮询 + 主循环 200ms 分片 sleep，空闲时每秒 ~25 次无效唤醒。量级不大但与"<0.5% CPU"宣称叠加采集开销后余量紧张，改为条件变量/阻塞 accept 可归零。
4. **前端 5s 全量轮询**：Overview 每 5s 拉全量节点列表，节点数增长后线性放大边缘请求与 JSON 解析；无 ETag/增量机制，无页面隐藏暂停（规范 §10s 轮询后台暂停未落实）。
5. **两套后端的隐性成本**：D1 版 Functions 若被误部署，将产生 D1 写配额消耗，直接破坏"零成本"卖点——这不是性能问题而是商业模型风险。

---

## 3. 优化目标与验收标准

### 3.1 目标（SMART）

| 编号 | 目标 | 度量 | 验收标准 |
|------|------|------|----------|
| A0 | 建立性能与正确性基线 | 基准报告 | 阶段 0 产出：空闲/满载 RSS、CPU%、单轮采集耗时、推送 P95 延迟的实测记录（Linux x86_64 与 Windows 各一） |
| A1 | 消除全部模拟/硬编码数据 | 代码扫描 + 契约测试 | `grep` 审计清单归零：load/disks/interfaces/月流量均来自真实采集；fallback 数据 `quality=estimated` 且 `status=degraded`；延迟矩阵接通真实探测或显式标注"未启用" |
| A2 | 断网零丢失闭环 | 故障注入测试 | 断网 ≥10 分钟注入 → 恢复后 WAL 全部按序重放，服务端按幂等键去重后快照 sequence 无空洞；`pending_count()` 返回真实积压数并驱动健康降级 |
| A3 | 弱网可靠性 | 故障注入测试 | 5xx/超时按 1→60s 指数退避重试；连败 5 次熔断 30s；401/403 首次即锁存 critical；409 不重试；批 ≤6 快照且 ≤1MiB（硬上限 4MiB 校验保留） |
| A4 | 调度合规 | 并发测试 | 采集/推送/心跳三通道隔离：人为阻塞推送 30s 期间，采集间隔漂移 <1s、心跳按 30s 正常发出；防重入 CAS 生效 |
| A5 | 资源占用守住宣称 | 基准复测 | 稳态 RSS <15 MiB、CPU <0.5%（10s 采集间隔、单推送端点、空闲 HTTP 场景），对比 A0 基线不劣化 |
| A6 | 前端单后端 + 体积达标 | 构建产物审计 | 仅保留零 KV 写 `_worker.js` 一条链路；Console 首屏 JS+CSS ≤61 KiB gzip；CI 体积预算检查硬失败 |
| A7 | mock 数据显式隔离 | UI 验收 | 任何 mock/演示数据必须带全局"演示模式"横幅与节点级徽标；API 失败显示错误态而非静默假数据 |
| A8 | 文档口径统一 | 文档审计 | USER_GUIDE 全部默认值与代码 `config/mod.rs` default 逐项比对通过；冲突项以"代码为准修文档"或"文档为准修代码"逐条裁决并记录 |
| A9 | 契约与安全回归 | CI | 34 项既有测试全绿 + 新增可靠性测试；clippy -D warnings；前端 type-check/lint 去掉软失败；Systemd 加固项落地 |

### 3.2 非目标（本期不做）

- 不引入异步运行时重写（tokio 全家桶）——保持 blocking + 少量线程的轻量模型；
- 不做多租户/计费/用户体系——维持"口令 + 只读"安全模型；
- 不新增移动端原生应用；
- 契约保持 v1.0 向后兼容，新增字段只增不改（延迟探测若需新分区，走 v1.1 增量提案，见 §7.4）。

---

## 4. 前端架构选型与技术栈评估

### 4.1 现状评估

| 维度 | 现状 | 评估结论 |
|------|------|----------|
| 框架 | Vue 3.5 + `<script setup>` + TS 5.6 | **保留**。生态成熟、体积可控，重写框架无收益（HD-03 已裁决 Vue3） |
| 构建 | Vite 5 | **保留**，升级至 Vite 6/7 视依赖兼容性另行评估，非本期必做 |
| 样式 | Tailwind 3.4 | **保留**。产物体积主因不在 CSS；按需 purge 已生效 |
| 状态 | Pinia 注册未用，ref + Web Storage 散落 | **重构**：建 3 个 store（见 §5.2），Web Storage 仅做持久化适配层 |
| 路由 | 3 页 + 手写鉴权跳转 | **保留结构**，鉴权收敛到路由守卫 + auth store |
| 图表 | 手写 SVG 双折线 | **保留手写 SVG**。引入 ECharts/Chart.js 将增加 100–300 KiB，直接击穿 61 KiB 预算；现有动态标尺实现质量可用，抽为通用组件即可 |
| 后端 | Functions+D1 与 `_worker.js` 并存 | **裁决：保留 `_worker.js` 零 KV 写链路，归档 D1 版**（理由见 §4.2） |
| 图标 | lucide 按需引入 | 保留，审计 tree-shaking  effectiveness |

### 4.2 关键选型裁决

**裁决 1：边缘后端统一到 `_worker.js`（Cache API + 热内存）**
- 理由：零 KV/D1 写是产品核心卖点；D1 版的分钟桶历史（metrics_1m）在免费版有写配额，与商业模型冲突。
- 代价与补偿：热内存 + Cache（max-age 300s）无持久历史 → 历史曲线降级为"边缘保留窗口内尽力而为"，前端对缺失点显式 null（契约已规定不补 0）；长期历史需求引导用户走 Prometheus Pull 自建（见 §7.3），不在边缘免费层承诺。
- D1 版代码移入 `console/legacy-functions/` 归档并在 README 标注"付费扩展参考实现，默认不部署"，保留其 Cloudflare Access JWT 鉴权代码作为未来付费版素材。

**裁决 2：不引入图表库、不引入 UI 组件库**
- 61 KiB gzip 预算下，任何组件库（Naive UI/Element Plus 均 >100 KiB）都不可行；现有 Tailwind + 手写组件路线正确，重构重点是**组件化拆分**而非换库。

**裁决 3：数据层引入轻量请求封装，不引入 TanStack Query 类库**
- 自建 `usePolling` composable（约 100 行）：统一 10s 间隔（对齐前端规范，替换现状 5s）、`document.visibilitychange` 后台暂停、AbortController 取消、错误态显式化、可选 ETag 协商。避免为单一轮询场景引入 ~13 KiB 依赖。

### 4.3 体积预算分配（目标 ≤61 KiB gzip）

| 构成 | 预算 | 手段 |
|------|------|------|
| Vue runtime + router + pinia | ~22 KiB | 保持现状，Pinia 实建 store 增量 <1 KiB |
| 页面与组件代码 | ~25 KiB | NodeDetail 巨型 SFC 拆分 + 路由级懒加载（Overview 首屏，Detail 按需） |
| 样式（Tailwind purge 后） | ~6 KiB | 清理未用类 |
| mock 数据 | ~4 KiB | **移出主包**：mock/nodes.ts 改为动态 import，仅演示模式加载 |
| 余量 | ~4 KiB | CI `size-limit` 硬门限，超预算构建失败 |

---

## 5. 功能模块拆分与交互流程设计

### 5.1 后端模块改造清单

```text
src/
├── main.rs            # 改造：删除模拟数据分支；启动改为组装 scheduler 三通道
├── scheduler/         # 启用：采集线程(CAS防重入) + 推送线程(消费队列) + 心跳线程(独立30s)
│                      #   通道间用 std::sync::mpsc 有界队列(容量=批上限×2)，满则丢最旧并计数
├── collectors/
│   ├── network.rs     # 扩展：真实网卡列表/差分吞吐接入常驻模式；新增可选 ICMP/TCP 延迟探测模块
│   ├── load.rs (新增) # Linux /proc/loadavg；Windows 按规范 EWMA 合成并标 estimated
│   └── fallback.rs    # 修正：status=degraded, quality=estimated
├── output/push.rs     # 扩展：组批(≤6/≤1MiB/30s flush)、指数退避1→60s、熔断(5败/30s)、
│                      #   401/403锁存critical、409不重试；发送成功→WAL ack水位推进
├── wal/mod.rs         # 闭环：pending_count真实计数；recover→重放队列(按sequence序)；
│                      #   ack后删段；坏段.corrupt隔离；CRC文案改IEEE CRC32
├── health/mod.rs      # 补90%独立水位；接通warning_ratio配置；WAL积压检查接真实计数
└── cli/               # agent_id持久化复用(--once与常驻同源)；实现--no-state；退出码3/4/5接线
```

**线程模型（目标态）**：主线程（信号/生命周期）+ 采集线程 + 推送线程 + 心跳线程 + HTTP 线程 ≈ 5 线程，全部 std 原语，无异步运行时，满足 A5 资源预算。

### 5.2 前端模块拆分

```text
console/src/
├── stores/                      # 新建
│   ├── auth.ts                  # 口令校验(远程verify为准，本地仅缓存会话)、只读/管理模式
│   ├── nodes.ts                 # 节点列表缓存、轮询数据、演示模式标志、localStorage持久化适配
│   └── settings.ts              # 告警规则、出账日配置(管理端)
├── composables/
│   ├── usePolling.ts            # 统一轮询：10s、后台暂停、AbortController、错误态
│   └── useNodeHistory.ts        # 滑窗历史(最近20点)，null缺口显式处理
├── components/
│   ├── charts/LineChart.vue     # 从NodeDetail抽出的通用SVG双折线(动态标尺)
│   ├── NodeCard.vue / NodeTable.vue
│   ├── QuotaProgress.vue        # 月配额进度条(80/90双水位配色)
│   ├── LatencyMatrix.vue        # 延迟矩阵：数据驱动，未启用时显示"未开启探测"占位
│   └── DemoBanner.vue           # 全局演示模式横幅(mock隔离硬要求)
├── api/client.ts                # 唯一API封装：信封解包、错误分类(网络/401/403/5xx)、
│                                #   401→auth store跳登录，5xx→错误态组件(禁止静默mock)
├── pages/                       # Overview/NodeDetail/Login 瘦身为编排层
└── mock/                        # 动态import，仅"演示模式"显式开启或部署方配置允许时加载
```

### 5.3 关键交互流程

**流程 1：访客浏览（只读）**
打开 Overview → auth store 判定未登录 → 只读横幅常驻 → usePolling 每 10s 拉 `/api/readonly/overview`（public view）→ 成功渲染；失败显示"数据获取失败，重试中"错误态 + 上次成功数据带时间戳标注（**不再静默换 mock**）→ 页面隐藏时暂停轮询。

**流程 2：管理员操作**
点击管理入口 → 口令提交 `/api/auth/verify`（服务端校验 `ADMIN_PASSWORD`）→ 成功颁发会话 Bearer → 路由守卫放行写操作（增删节点/标签/告警规则）→ 401 过期统一跳登录，403 降级只读并提示。

**流程 3：节点详情与历史**
进入 `/nodes/:id` → 拉 `?view=full`（需鉴权，未登录按前端规范降级 public 字段）→ useNodeHistory 维护滑窗 → 缺失点渲染断线（null 不补 0）→ 延迟矩阵读快照扩展字段，无数据显式"未启用"。

**流程 4：探针断网恢复（前后端协同）**
断网 → push 失败 → 快照入 WAL（真实 pending 计数）→ 健康降级 degraded（积压>1000 → critical）→ 心跳独立线程仍尝试发送 → 网络恢复 → 推送线程按 sequence 序重放 WAL（携带原幂等键）→ `_worker.js` 按 `(agent_id, instance_id, sequence)` 去重 → ack 推进水位删段 → 前端 online 判定恢复（90s 窗口）。

**流程 5：月结配额告警**
真实网卡差分累计出站流量（虚拟网卡过滤后）→ CycleTrafficManager 跨月重置 → ratio≥0.80 健康 degraded + 前端进度条黄 → ≥0.90 独立告警档 → ≥1.0 critical + Webhook/Telegram（10 分钟冷却）→ 前端配额专卡红色横幅。

---

## 6. 前后端协同机制与数据接口规范

### 6.1 协同原则

1. **契约单一事实之源**：`contract/sprobe_contract_v1_0.schema.json` 冻结字段语义；任何接口变更先改 Schema → 双端契约测试（Rust jsonschema 测试 + 前端 TS 类型生成）同 PR 合入，禁止单端先行。
2. **口径裁决机制**：D12 冲突项建立裁决表（附录 A），每项标注"以代码为准/以规范为准"，裁决后同步修改另一侧并在审计文档销项。默认原则：**用户可见默认值以 USER_GUIDE 为准修代码，协议内部参数以后端规范 v1.3 为准修文档**——例外需逐条记录理由。
3. **幂等与去重**：上报幂等键 `(agent_id, instance_id, sequence)` + `X-Sprobe-Batch-Id` 头；agent_id 持久化（D07 修复）是幂等生效的前提，列为阶段 1 首项。
4. **错误体统一**：沿用 v1.3 嵌套错误体；前端 api/client.ts 按 code 分类处理，禁止吞错。

### 6.2 接口清单（目标态）

| 端点 | 方向 | 鉴权 | 说明 |
|------|------|------|------|
| `POST /api/v1/ingest` | Agent→边缘 | Bearer Token | gzip 批 ≤6 快照/≤1MiB（硬校验 4MiB）；幂等头；成功回 ack 水位 |
| `POST /api/v1/heartbeat` | Agent→边缘 | Bearer Token | 独立 30s；在线判定 max(last_push, last_heartbeat) ≤90s |
| `GET /api/readonly/overview` | 前端→边缘 | 公开 | 信封 {schema_version, generated_at, view, summary, nodes, next_cursor}；10s 轮询 |
| `GET /api/readonly/nodes/:id?view=full` | 前端→边缘 | full 需 Bearer | agent_runtime + snapshot；public 视图脱敏 labels 白名单 |
| `POST /api/auth/verify` | 前端→边缘 | 口令 | 校验 ADMIN_PASSWORD，颁发会话令牌 |
| `GET /metrics`（探针本地） | Prometheus→Agent | 仅回环 | 0.0.4 文本；端口冲突项按附录 A 裁决 |
| `GET /healthz /readyz /status` | 运维→Agent | 仅回环 | readyz 含 warmup 503 语义 |

### 6.3 延迟探测的契约增量提案（v1.1，阶段 4 评审）

- 采集端：可选 TCP connect RTT 探测（目标列表可配置，默认电信/联通/移动/CF 等公共 anycast 端点），避免 ICMP 需要的原始套接字权限；采样频率 slow 档（300s），每目标 3 次取中位数。
- Schema：`network` 分区新增可选 `latency` 子对象 `{targets:[{name, address, rtt_ms, loss_ratio, sampled_at}], meta:SectionMeta}`；未启用时整键缺省（不写假值）。
- 前端 LatencyMatrix 数据驱动渲染，缺省显示"未启用探测"引导配置——**彻底移除硬编码演示值**。
- 兼容性：可选字段，v1.0 消费方不受影响；Schema 版本号升 1.1 需契约评审门通过。

### 6.4 历史数据策略（零 KV 写约束下的诚实降级）

- 边缘只承诺"热内存 + Cache 窗口内"的近期数据（约 5 分钟 max-age + 内存驻留期），历史曲线缺失点显式 null。
- 长期历史两条正规路径：① Prometheus Pull + 用户自建 Grafana（ops/prometheus 补资产）；② 归档的 D1 版作为付费扩展文档化。前端与 README 不再暗示边缘具备持久历史能力。

---

## 7. 实施路径与阶段性里程碑

> 排序原则：先让数据可信（P0），再让链路可靠（P0），再让调度合规（P1），前端重构与后端可靠性并行推进但集成验收在后，最后统一口径与发布。每阶段 Gate 未通过不得进入下一阶段。

### 阶段 0：基线与裁决（前置，短周期）
- 建立 A0 性能基线（Linux/Windows 实测 RSS、CPU、采集耗时、推送延迟）；
- 完成 D12 口径裁决表（附录 A）与 D09 后端选型裁决评审；
- CI 修复：前端 type-check/lint 去软失败（D18）、加 size-limit 体积门（先记录现值，阶段 3 收紧到 61 KiB）；
- **Gate G0**：基线报告 + 裁决表评审通过。

### 阶段 1：数据可信（P0 数据面）
- 修复 D01/D02：常驻模式接入真实 load（新建 load.rs）、disks I/O、网卡列表与差分吞吐、CycleTraffic 真实累计；
- 修复 D07：agent_id 持久化、--no-state 实现；
- 修复 D16：fallback 标 degraded/estimated；
- 修复 D13：90% 独立水位 + warning_ratio 接线；
- **Gate G1（对应 A1）**：模拟数据扫描清单归零；契约测试全绿；真实流量与 `sar`/`df` 抽样比对误差在规范口径内。

### 阶段 2：链路可靠（P0 可靠性闭环）
- D05：组批（≤6 快照/≤1MiB/30s flush）；
- D04：退避 1→60s、熔断 5 败/30s、401/403 锁存、409 不重试；
- D03：WAL 真实 pending_count、recover→按序重放→ack 删段闭环、坏段隔离、CRC 文案修正（D15）；
- 退出码 3/4/5 接线（D17 部分）；
- **Gate G2（对应 A2/A3）**：断网 10 分钟故障注入零丢失；弱网（丢包 30%）注入下最终送达率 100%（WAL 容量内）；幂等去重测试通过。

### 阶段 3：调度合规 + 前端重构（可并行，P1）
**后端线**：
- D06：启用 scheduler 三通道（采集/推送/心跳独立线程 + 有界队列），删除 main 内联循环；
- D20：HTTP 阻塞 accept、主循环条件变量化；
- A5 复测：对照 G0 基线守住 15 MiB / 0.5%。

**前端线**：
- D09：D1 版归档，`_worker.js` 成为唯一部署链路，补 wrangler.toml（审计 backlog）；
- D11：建 auth/nodes/settings 三 store + api/client.ts + usePolling（10s、后台暂停）；
- D10/A7：错误态显式化、DemoBanner、mock 动态 import 移出主包；
- 组件拆分（LineChart/NodeCard/QuotaProgress/LatencyMatrix 占位版）+ 路由懒加载；
- D14：体积压回 ≤61 KiB gzip，size-limit 硬门限生效；
- **Gate G3（对应 A4/A5/A6/A7）**：阻塞推送 30s 采集漂移 <1s、心跳不受影响；资源复测达标；构建体积达标；断网 UI 走查无静默 mock。

### 阶段 4：延迟探测 + 体验补齐（P1）
- 契约 v1.1 增量评审（§6.3）→ TCP RTT 探测模块 → LatencyMatrix 真实数据驱动（D08）；
- ops 资产补齐（D19）：Windows 服务脚本、Dockerfile（host 网络说明）、Prometheus 抓取配置 + Grafana 面板 JSON；
- Systemd 沙箱加固（D17）：ProtectSystem=strict、ReadWritePaths=/var/lib/sprobe、NoNewPrivileges 等，验证 WAL 路径可写；
- **Gate G4**：延迟数据端到端可见且未启用时显式占位；三种部署方式按 USER_GUIDE 走查通过。

### 阶段 5：口径统一与发布（P2 收尾）
- D12：按裁决表同步 USER_GUIDE/规范/代码三侧，审计文档销项（D21）；
- README 修正：体积徽章接 CI 实测、延迟特性标注实际能力、历史数据能力边界如实描述；
- 全量回归：cargo test（34+新增）、clippy、e2e（verify_m2/m3 扩展断网重放场景）、7 目标 release 矩阵构建；
- **Gate G5（对应 A8/A9）**：文档-代码默认值逐项比对脚本通过；发布 v0.2.0。

### 里程碑依赖图

```text
G0 基线/裁决
 └─> 阶段1 数据可信 ──> 阶段2 链路可靠 ──┐
      └────────────(前端线可提前启动)──> 阶段3 调度+前端重构 ──> 阶段4 延迟/ops ──> 阶段5 发布
```

---

## 8. 优先级排序汇总

| 优先级 | 工作项 | 对应问题 | 阶段 |
|--------|--------|----------|------|
| P0-1 | 常驻模式真实数据接入（load/disks/网卡/月流量） | D01 D02 | 1 |
| P0-2 | agent_id 持久化（幂等前提） | D07 | 1 |
| P0-3 | WAL 回放闭环 + 真实积压计数 | D03 | 2 |
| P0-4 | Push 重试/退避/熔断 + 组批 | D04 D05 | 2 |
| P1-1 | 三通道调度 + 独立心跳 | D06 | 3 |
| P1-2 | 前端单后端裁决落地 + 状态层重构 | D09 D11 | 3 |
| P1-3 | mock 显式隔离 + 错误态 | D10 | 3 |
| P1-4 | 体积预算达标 + CI 硬门 | D14 D18 | 0/3 |
| P1-5 | 健康 90% 水位 + warning_ratio | D13 | 1 |
| P1-6 | 延迟探测契约 v1.1 + 实现 | D08 | 4 |
| P2-1 | 文档口径统一 + 审计销项 | D12 D21 | 5 |
| P2-2 | Systemd 加固 + 退出码 + CRC 文案 + fallback 语义 | D15 D16 D17 | 1/2/4 |
| P2-3 | ops 资产补齐 + 忙轮询消除 | D19 D20 | 3/4 |

---

## 9. 潜在技术风险与资源约束

### 9.1 技术风险

| 风险 | 等级 | 影响 | 缓解措施 |
|------|------|------|----------|
| WAL 重放引入重复上报，边缘去重键实现有缺陷 | 高 | 数据重复/流量虚高 | 阶段 2 先写幂等去重契约测试再实现重放；重放携带原 batch 幂等键；e2e 断网场景断言 sequence 无重复无空洞 |
| 三通道线程化引入死锁/队列积压 | 高 | 探针卡死或内存超预算 | 有界队列+满丢最旧计数；CAS 防重入已有实现直接启用；A5 资源复测作为硬门 |
| 热内存 + Cache 架构在边缘节点冷启动/驱逐时丢近期数据 | 中 | 前端短暂空窗 | 如实降级（null 缺口 + 时间戳标注），README 明确能力边界；不为此引入 KV 写破坏零成本模型 |
| 体积压回 61 KiB 与功能补齐（store/错误态/横幅）冲突 | 中 | A6 不达标 | 预算分配表（§4.3）先行；mock 移出主包释放 ~4 KiB；路由懒加载；每 PR 跑 size-limit |
| 契约 v1.1 增量破坏 v1.0 消费方 | 中 | 旧前端/测试失败 | 只增可选字段；双版本契约测试并行；评审门通过才合入 |
| TCP RTT 探测被目标端限流/防火墙拦截 | 中 | 延迟数据缺失 | 探测失败标 SectionMeta errors + quality=degraded，不写假值；目标列表可配置 |
| Systemd 加固导致 WAL/配置路径不可写 | 低 | 服务启动失败 | ReadWritePaths 显式白名单；阶段 4 在主流发行版走查 |
| USER_GUIDE 与代码双向修改引发新口径漂移 | 低 | 文档再度失真 | 阶段 5 引入"默认值比对脚本"进 CI，杜绝回潮 |

### 9.2 资源约束

- **人力**：原计划为 12 个 AI 角色协作 + 11 项人工决策门模式；本计划新增 2 项人工决策门——HD-A（阶段 0 后端选型与口径裁决）、HD-B（阶段 4 契约 v1.1 评审），其余沿用既有机制。
- **算力**：禁止在 ≤1GB 内存 VPS 上编译（既有约束）；7 目标 release 矩阵依赖 CI，musl 交叉构建时长需在 G0 摸底。
- **平台配额**：Cloudflare 免费层 Workers 请求额度、Cache API 无持久性保证——组批（P0-4）是请求数下降的关键杠杆；一切方案不得引入 KV/D1 常态写。
- **测试环境**：故障注入需可控断网/丢包环境（本地 mock ingest + tc/Clumsy 类工具）；Windows 服务路径需真实 Windows 环境走查（当前开发机即 Windows，可复用）。
- **兼容性**：WAL 记录头格式本期不变更（仅修文案），保证升级时旧段可读；agent_id 持久化迁移需处理"已有随机 id 节点"的服务端合并策略（阶段 1 设计时明确）。

---

## 附录 A：文档口径冲突裁决表（阶段 0 填写评审）

| 冲突项 | USER_GUIDE | 后端规范 v1.3 | 建议裁决 | 理由 |
|--------|-----------|---------------|----------|------|
| WAL 容量 | 100 MiB | 96 MiB | 以规范为准（96 MiB），修 UG | 96=12×8MiB 整段对齐，代码已按 96 实现 |
| fsync 策略 | every_sec | batch | 以规范为准（batch），修 UG | 断电丢 ≤1 批是规范明示权衡；every_sec 可作可选值保留 |
| Prometheus 端口 | 9102 | 9101 | 以代码实测为准，双侧统一 | 避免与既有 node_exporter 9100 系冲突即可，裁决后全链路同步 |
| 批量参数 | 5 快照/5s | 6 快照/1MiB/30s | 以规范为准，修 UG | 阶段 2 按规范实现组批 |
| fast 采集间隔 | 5s | 10s | 以规范为准（10s），修 UG | 资源宣称基于 10s 口径 |
| 进程 Top-N | 10 | 20 | 以规范为准（Top20），修 UG | 契约 processes 分区按 20 校验 |
| 心跳间隔 | 10s | 30s | 以规范为准（30s），修 UG | 在线窗口 90s = 3×心跳，语义自洽 |
| Console 体积 | 61 KiB | —（审计实测 75.44） | 以 61 KiB 为目标修代码 | 阶段 3 体积门兑现宣称 |

> 裁决表经 HD-A 评审确认后生效；每项落地时在 `docs/audit/` 销项并链接修改 PR。

## 附录 B：验收测试清单（新增）

1. 断网重放 e2e：断网 10min → 恢复 → sequence 连续性 + 幂等去重断言；
2. 弱网注入：30% 丢包下退避/熔断行为断言（mock ingest 可编程故障）；
3. 调度隔离：阻塞推送 30s，采集漂移 <1s、心跳按期；
4. 资源基准：稳态 RSS/CPU 采样脚本（对照 G0 基线）；
5. 模拟数据扫描：CI grep 黑名单（硬编码 load/流量/延迟值模式）；
6. 前端体积门：size-limit ≤61 KiB gzip 硬失败；
7. 默认值比对：解析 config default 与 USER_GUIDE 表格逐项比对脚本；
8. UI 走查：断网/401/403/演示模式四态截图验收，无静默 mock。

---

*本计划为 v1.0 评审稿。执行中如与本计划冲突，以契约 Schema 与阶段 Gate 为准；计划变更需更新版本号并记录变更理由。*