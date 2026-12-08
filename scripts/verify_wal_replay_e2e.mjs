#!/usr/bin/env node
// 可靠性端到端验收测试：断网写入 WAL → 重连恢复按序重放（零空洞校验）

import { spawn } from 'node:child_process'
import http from 'node:http'
import zlib from 'node:zlib'
import fs from 'node:fs'
import path from 'node:path'

const PORT = 9882
const WAL_DIR = path.resolve('./target/e2e_wal_replay')
fs.rmSync(WAL_DIR, { recursive: true, force: true })
fs.mkdirSync(WAL_DIR, { recursive: true })

const cfgPath = path.resolve('./target/e2e_wal_replay.toml')
fs.writeFileSync(
  cfgPath,
  `schema_version = "1.0"
[agent]
hostname = "wal-replay-node"
[collect]
fast_interval_seconds = 1
[storage.wal]
dir = "${WAL_DIR.replace(/\\/g, '/')}"
fsync = "always"
[output.push]
enabled = true
endpoint = "http://127.0.0.1:${PORT}/api/v1/ingest"
heartbeat_endpoint = "http://127.0.0.1:${PORT}/api/v1/heartbeat"
token_file = ""
interval_seconds = 1
batch_max_snapshots = 2
heartbeat_interval_seconds = 2
gzip = true
allow_insecure = true
tls_insecure_skip_verify = true
[output.prometheus]
enabled = false
`
)

const bin = fs.existsSync('./target/release/sprobe.exe')
  ? path.resolve('./target/release/sprobe.exe')
  : path.resolve('./target/debug/sprobe.exe')

// 1. 断网阶段：服务端未启动，运行探针 3.6 秒积压快照到 WAL
console.log('==> [1/3] 断网阶段：无服务端接收，运行探针采集 3.6s 并落盘 WAL...')
const agent1 = spawn(bin, ['-c', cfgPath], {
  env: { ...process.env, SPROBE_TOKEN: 'replay-secret' },
  stdio: ['ignore', 'pipe', 'pipe'],
})
await new Promise((r) => setTimeout(r, 3600))
agent1.kill('SIGINT')
await new Promise((r) => agent1.once('exit', r))

// 2. 启动可记录 sequence 序列的 Ingest 服务端
const receivedSeqs = []
const server = http.createServer(async (req, res) => {
  const chunks = []
  for await (const c of req) chunks.push(c)
  let buf = Buffer.concat(chunks)
  if (req.headers['content-encoding'] === 'gzip') {
    buf = zlib.gunzipSync(buf)
  }
  const body = JSON.parse(buf.toString('utf8'))
  if (req.url === '/api/v1/ingest') {
    for (const s of body.snapshots || []) {
      receivedSeqs.push(s.sequence)
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        schema_version: '1.0',
        status: 'accepted',
        batch_id: body.batch_id,
        accepted: (body.snapshots || []).length,
        duplicates: 0,
        rejected: [],
        server_time: new Date().toISOString(),
      })
    )
    return
  }
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ status: 'ok', server_time: new Date().toISOString() }))
})

await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve))
console.log('==> [2/3] 恢复阶段：启动服务端并重启探针，验证 WAL 按序重放...')

const agent2 = spawn(bin, ['-c', cfgPath], {
  env: { ...process.env, SPROBE_TOKEN: 'replay-secret' },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let replayLog = ''
agent2.stdout.on('data', (d) => {
  replayLog += d.toString()
})
agent2.stderr.on('data', (d) => {
  replayLog += d.toString()
})

await new Promise((r) => setTimeout(r, 3200))
agent2.kill('SIGINT')
await new Promise((r) => agent2.once('exit', r))
server.close()

// 3. 断言序列从 1 开始严格连续无空洞无重复
console.log('==> [3/3] 校验重放序列:', receivedSeqs)
if (receivedSeqs.length < 3) {
  console.error(replayLog)
  throw new Error(`期望至少重放并新采集 >=3 条快照，实际仅有 ${receivedSeqs.length} 条`)
}
if (receivedSeqs[0] !== 1) {
  throw new Error(`期望从 seq=1 开始连续重放，实际首条为 ${receivedSeqs[0]}`)
}
for (let i = 1; i < receivedSeqs.length; i += 1) {
  if (receivedSeqs[i] !== receivedSeqs[i - 1] + 1) {
    throw new Error(`序列存在空洞或乱序: ${JSON.stringify(receivedSeqs)}`)
  }
}

fs.rmSync(cfgPath, { force: true })
fs.rmSync(WAL_DIR, { recursive: true, force: true })
console.log(`🎉 WAL 断网重放闭环验证通过：共接收 seq 1..${receivedSeqs[receivedSeqs.length - 1]}，零空洞零重复！`)
