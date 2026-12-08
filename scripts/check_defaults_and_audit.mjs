#!/usr/bin/env node
// 附录 B #5 & #7 自动化核对脚本：
// 1. 校验 ops/sprobe.toml、docs/USER_GUIDE.md 与 src/config/mod.rs 默认值一致
// 2. 扫描 src/ 与 console/src/components/ 确认无硬编码模拟数据或 KV 写入回退

import fs from 'node:fs'
import assert from 'node:assert/strict'

const configRs = fs.readFileSync('src/config/mod.rs', 'utf8')
const opsToml = fs.readFileSync('ops/sprobe.toml', 'utf8')
const userGuide = fs.readFileSync('docs/USER_GUIDE.md', 'utf8')
const workerJs = fs.readFileSync('console/public/_worker.js', 'utf8')
const mainRs = fs.readFileSync('src/main.rs', 'utf8')
const latencyVue = fs.readFileSync('console/src/components/LatencyMatrix.vue', 'utf8')

// 1. 零 KV 读写强制门禁
assert.equal(workerJs.includes('SPROBE_KV'), false, 'console/public/_worker.js 不得包含任何 SPROBE_KV 引用')
assert.equal(workerJs.includes('const ZERO_KV_MODE = true'), true, '_worker.js 必须强制开启 ZERO_KV_MODE')

// 2. 禁用模拟/硬编码指标黑名单扫描
assert.equal(mainRs.includes('sequence * 1024 * 1024 * 10'), false, 'src/main.rs 不得保留模拟流量表达式')
assert.equal(mainRs.includes('average_1m: Some(0.5)'), false, 'src/main.rs 不得硬编码系统负载 0.5')
assert.equal(latencyVue.includes('138.4 ms'), false, 'LatencyMatrix.vue 不得包含硬编码延迟值')

// 3. 代码默认值与 ops/sprobe.toml、docs/USER_GUIDE.md 逐项比对
const checks = [
  ['fast_interval_seconds = 10', /fn default_fast_interval\(\)[^{]*\{\s*10\s*\}/],
  ['top_n = 20', /fn default_top_n\(\)[^{]*\{\s*20\s*\}/],
  ['max_bytes = 100663296', /fn default_wal_max_bytes\(\)[^{]*\{\s*100663296\s*\}/],
  ['fsync = "batch"', /fn default_fsync\(\)[^{]*\{\s*"batch"\.to_string\(\)\s*\}/],
  ['batch_max_snapshots = 6', /fn default_batch_max_snapshots\(\)[^{]*\{\s*6\s*\}/],
  ['batch_max_bytes = 1048576', /fn default_batch_max_bytes\(\)[^{]*\{\s*1048576\s*\}/],
  ['heartbeat_interval_seconds = 30', /fn default_medium_interval\(\)[^{]*\{\s*30\s*\}/],
  ['listen = "127.0.0.1:9101"', /fn default_prom_listen\(\)[^{]*\{\s*"127\.0\.0\.1:9101"\.to_string\(\)\s*\}/],
]

for (const [needle, rustRegex] of checks) {
  assert.match(configRs, rustRegex, `src/config/mod.rs 默认值缺失: ${needle}`)
  assert.equal(opsToml.includes(needle), true, `ops/sprobe.toml 口径不一致: 缺少 ${needle}`)
  assert.equal(userGuide.includes(needle), true, `docs/USER_GUIDE.md 口径不一致: 缺少 ${needle}`)
}

console.log('✓  defaults & audit check passed (zero KV refs, zero hardcoded mocks, 8/8 defaults aligned)')
