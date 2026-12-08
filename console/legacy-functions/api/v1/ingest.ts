// Cloudflare Pages Functions: POST /api/v1/ingest（形态 B）
// 口径：docs/frontend/sprobe_v1_2.md 第 7 章、docs/backend/rust_v1_3.md 4.8/6.x、契约 v1.0
// - 请求级幂等键：X-Sprobe-Batch-Id（缺失时回退 body.batch_id）
// - 单批解压后硬上限 4 MiB；快照数 ≤ 100（形态 B 建议 ≤ 3 / 256 KiB）
// - 旧批次不覆盖 snapshots_latest（按 collected_at 单调）
// - metrics_1m 按分钟桶写入，网络吞吐仅聚合 class === 'physical' 且无 master 的接口

import { errorResponse, jsonResponse, SCHEMA_VERSION } from '../../_lib/http'
import { minuteBucket, physicalThroughput } from '../../_lib/shape'
import type { Env, PagesFunction, SnapshotLike } from '../../_lib/types'

const MAX_BODY_BYTES = 4 * 1024 * 1024
const MAX_RAW_BYTES = 8 * 1024 * 1024
const MAX_SNAPSHOTS = 100
const MAX_METRIC_BUCKETS = 3

class PayloadTooLarge extends Error {}

async function readStreamCapped(stream: ReadableStream<Uint8Array>, cap: number): Promise<string> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > cap) throw new PayloadTooLarge(`解压后批次超过 ${cap} 字节`)
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder('utf-8').decode(merged)
}

async function readRequestBody(request: Request): Promise<string> {
  const encoding = (request.headers.get('Content-Encoding') || '').toLowerCase()
  const body = request.body
  if (!body) return ''

  if (encoding === 'gzip') {
    const decompressed = body.pipeThrough(new DecompressionStream('gzip'))
    return readStreamCapped(decompressed, MAX_BODY_BYTES)
  }
  const bytes = await readStreamCapped(body, MAX_RAW_BYTES)
  if (bytes.length > MAX_BODY_BYTES) throw new PayloadTooLarge('批次超过 4 MiB')
  return bytes
}

interface ValidationIssue {
  message: string
}

// A-03 禁写项：前后端一律使用完整路径，简写字段在入口处直接拒绝（422），
// 避免 cpu.iowait_ratio / network.interfaces[].errors 这类写法被静默写入 D1。
const FORBIDDEN_CPU_KEYS = ['usage_ratio', 'idle_ratio', 'iowait_ratio', 'steal_ratio', 'iowait_seconds_total']
const FORBIDDEN_INTERFACE_KEYS = ['errors', 'dropped', 'rx_bytes', 'tx_bytes', 'rx', 'tx']
const FORBIDDEN_HEALTH_KEYS = ['push_auth_failed', 'pushAuthFailed']

function findForbiddenShorthand(snapshot: SnapshotLike & Record<string, unknown>): string | null {
  const cpu = snapshot.cpu as Record<string, unknown> | undefined
  if (cpu) {
    for (const key of FORBIDDEN_CPU_KEYS) {
      if (Object.prototype.hasOwnProperty.call(cpu, key)) {
        return `cpu.${key} 为简写路径，整机 CPU 请使用 cpu.total.${key}`
      }
    }
  }
  const interfaces = (snapshot.network as Record<string, unknown> | undefined)?.interfaces
  if (Array.isArray(interfaces)) {
    for (let i = 0; i < interfaces.length; i += 1) {
      const iface = interfaces[i] as Record<string, unknown> | null
      if (!iface || typeof iface !== 'object') continue
      for (const key of FORBIDDEN_INTERFACE_KEYS) {
        if (Object.prototype.hasOwnProperty.call(iface, key)) {
          return `network.interfaces[${i}].${key} 为简写路径，请使用 receive_${key === 'errors' ? 'errors' : key}_total 等完整字段`
        }
      }
    }
  }
  const health = snapshot.health as Record<string, unknown> | undefined
  if (health) {
    for (const key of FORBIDDEN_HEALTH_KEYS) {
      if (Object.prototype.hasOwnProperty.call(health, key)) {
        return `health.${key} 不是契约字段，请从 health.checks[] 按 id 查找`
      }
    }
  }
  return null
}

function validateBatch(batch: Record<string, unknown>, batchIdFromHeader: string | null): ValidationIssue | null {
  if (batch.schema_version !== SCHEMA_VERSION) {
    return { message: `不支持的 schema_version: ${String(batch.schema_version)}` }
  }
  const batchId = typeof batch.batch_id === 'string' ? batch.batch_id : ''
  if (batchIdFromHeader && batchId && batchIdFromHeader !== batchId) {
    return { message: 'X-Sprobe-Batch-Id 与 body.batch_id 不一致' }
  }
  if (!batchIdFromHeader && !batchId) {
    return { message: '缺少 batch_id（请求头 X-Sprobe-Batch-Id 或 body.batch_id）' }
  }
  if (typeof batch.agent_id !== 'string' || !batch.agent_id) return { message: '缺少 agent_id' }
  if (typeof batch.instance_id !== 'string' || !batch.instance_id) return { message: '缺少 instance_id' }

  const snapshots = batch.snapshots
  if (!Array.isArray(snapshots) || snapshots.length === 0) return { message: '快照列表为空' }
  if (snapshots.length > MAX_SNAPSHOTS) return { message: `快照数 ${snapshots.length} 超过上限 ${MAX_SNAPSHOTS}` }

  if (batch.snapshot_count !== undefined && Number(batch.snapshot_count) !== snapshots.length) {
    return { message: `snapshot_count=${String(batch.snapshot_count)} 与实际快照数 ${snapshots.length} 不一致` }
  }

  const sequences: number[] = []
  for (let i = 0; i < snapshots.length; i += 1) {
    const snapshot = snapshots[i] as SnapshotLike & Record<string, unknown>
    if (!snapshot || typeof snapshot !== 'object') return { message: `第 ${i} 个快照不是对象` }
    if (snapshot.schema_version !== SCHEMA_VERSION) {
      return { message: `第 ${i} 个快照 schema_version 非 ${SCHEMA_VERSION}` }
    }
    if (typeof snapshot.sequence !== 'number' || !Number.isInteger(snapshot.sequence) || snapshot.sequence < 0) {
      return { message: `第 ${i} 个快照缺少合法 sequence` }
    }
    if (typeof snapshot.collected_at !== 'string' || Number.isNaN(Date.parse(snapshot.collected_at))) {
      return { message: `第 ${i} 个快照缺少合法 collected_at` }
    }
    if (snapshot.agent?.agent_id !== batch.agent_id) {
      return { message: `第 ${i} 个快照 agent_id 与批次不一致` }
    }
    if (snapshot.agent?.instance_id !== batch.instance_id) {
      return { message: `第 ${i} 个快照 instance_id 与批次不一致` }
    }
    const shorthand = findForbiddenShorthand(snapshot)
    if (shorthand) {
      return { message: `第 ${i} 个快照违规：${shorthand}` }
    }
    sequences.push(snapshot.sequence)
  }
  for (let i = 1; i < sequences.length; i += 1) {
    if (sequences[i] <= sequences[i - 1]) return { message: '批次内快照 sequence 必须严格递增' }
  }
  if (batch.sequence_first !== undefined && Number(batch.sequence_first) !== sequences[0]) {
    return { message: 'sequence_first 与首个快照不一致' }
  }
  if (batch.sequence_last !== undefined && Number(batch.sequence_last) !== sequences[sequences.length - 1]) {
    return { message: 'sequence_last 与末尾快照不一致' }
  }
  return null
}

export const onRequestPost: PagesFunction<Env> = async (context) => {
  const { request, env } = context
  const noStore = { 'Cache-Control': 'no-store' }

  const authHeader = request.headers.get('Authorization')
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return errorResponse('unauthorized', '缺少有效的 Bearer 认证令牌', 401, false, noStore)
  }
  const token = authHeader.slice(7).trim()
  if (env.INGEST_TOKEN && token !== env.INGEST_TOKEN) {
    return errorResponse('unauthorized', '推送令牌无效', 401, false, noStore)
  }

  let bodyText: string
  try {
    bodyText = await readRequestBody(request)
  } catch (err) {
    if (err instanceof PayloadTooLarge) {
      return errorResponse('payload_too_large', err.message, 413, false, noStore)
    }
    const message = err instanceof Error ? err.message : String(err)
    return errorResponse('invalid_gzip', `Gzip 解包失败: ${message}`, 400, false, noStore)
  }

  let batch: Record<string, unknown>
  try {
    const parsed = JSON.parse(bodyText) as unknown
    if (!parsed || typeof parsed !== 'object') throw new Error('不是 JSON 对象')
    batch = parsed as Record<string, unknown>
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return errorResponse('invalid_json', `JSON 语法解析失败: ${message}`, 400, false, noStore)
  }

  const headerBatchId = request.headers.get('X-Sprobe-Batch-Id')
  if (batch.schema_version !== SCHEMA_VERSION) {
    return errorResponse(
      'unsupported_schema',
      `不支持的 schema_version: ${String(batch.schema_version)}，当前仅支持 ${SCHEMA_VERSION}`,
      400,
      false,
      noStore
    )
  }
  const issue = validateBatch(batch, headerBatchId)
  if (issue) {
    return errorResponse('validation_failed', issue.message, 422, false, noStore)
  }

  const agentId = batch.agent_id as string
  const instanceId = batch.instance_id as string
  const batchId = (headerBatchId || (batch.batch_id as string)) as string
  const snapshots = batch.snapshots as SnapshotLike[]
  const nowIso = new Date().toISOString()
  const snapshotCount = snapshots.length

  const firstSeq = snapshots[0].sequence as number
  const lastSeq = snapshots[snapshotCount - 1].sequence as number

  try {
    const existing = await env.DB.prepare(
      'SELECT status FROM ingest_batches WHERE agent_id = ? AND instance_id = ? AND batch_id = ?'
    )
      .bind(agentId, instanceId, batchId)
      .first<{ status: string }>()

    if (existing && existing.status === 'accepted') {
      return jsonResponse(
        {
          schema_version: SCHEMA_VERSION,
          status: 'accepted',
          batch_id: batchId,
          accepted: 0,
          duplicates: snapshotCount,
          rejected: [],
          server_time: nowIso,
        },
        200,
        noStore
      )
    }

    const statements = []

    statements.push(
      env.DB.prepare(
        `INSERT INTO ingest_batches (agent_id, instance_id, batch_id, first_sequence, last_sequence, received_at, status)
         VALUES (?, ?, ?, ?, ?, ?, 'accepted')
         ON CONFLICT (agent_id, instance_id, batch_id) DO UPDATE SET
           first_sequence = excluded.first_sequence,
           last_sequence = excluded.last_sequence,
           received_at = excluded.received_at,
           status = 'accepted'`
      ).bind(agentId, instanceId, batchId, firstSeq, lastSeq, nowIso)
    )

    const latestSnapshot = snapshots[snapshotCount - 1]
    const latestCollectedAt = latestSnapshot.collected_at as string

    // 旧批次不得覆盖最新快照：collected_at 单调递增才更新
    statements.push(
      env.DB.prepare(
        `INSERT INTO snapshots_latest (agent_id, instance_id, sequence, collected_at, snapshot_json, received_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (agent_id) DO UPDATE SET
           instance_id = excluded.instance_id,
           sequence = excluded.sequence,
           collected_at = excluded.collected_at,
           snapshot_json = excluded.snapshot_json,
           received_at = excluded.received_at
         WHERE excluded.collected_at > snapshots_latest.collected_at`
      ).bind(agentId, instanceId, latestSnapshot.sequence as number, latestCollectedAt, JSON.stringify(latestSnapshot), nowIso)
    )

    const hostname = latestSnapshot.agent?.hostname || 'unknown'
    const os = latestSnapshot.agent?.os || 'unknown'
    const arch = latestSnapshot.agent?.arch || 'unknown'
    const labelsJson = JSON.stringify(latestSnapshot.agent?.labels || {})
    const healthStatus = latestSnapshot.health?.status || 'unknown'
    const healthJson = JSON.stringify(latestSnapshot.health || {})
    const capabilitiesJson = JSON.stringify(latestSnapshot.collection?.capabilities || {})

    statements.push(
      env.DB.prepare(
        `INSERT INTO agents (
           agent_id, display_name, os, arch, labels_json, first_seen, last_seen, last_push_at,
           last_instance_id, last_sequence, last_collected_at, health_status, health_json,
           capabilities_json, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (agent_id) DO UPDATE SET
           display_name = excluded.display_name,
           os = excluded.os,
           arch = excluded.arch,
           labels_json = excluded.labels_json,
           last_seen = excluded.last_seen,
           last_push_at = excluded.last_push_at,
           last_instance_id = excluded.last_instance_id,
           last_sequence = CASE
             WHEN excluded.last_sequence > agents.last_sequence THEN excluded.last_sequence
             ELSE agents.last_sequence
           END,
           last_collected_at = CASE
             WHEN agents.last_collected_at IS NULL OR excluded.last_collected_at > agents.last_collected_at
               THEN excluded.last_collected_at
             ELSE agents.last_collected_at
           END,
           health_status = excluded.health_status,
           health_json = excluded.health_json,
           capabilities_json = excluded.capabilities_json,
           updated_at = excluded.updated_at`
      ).bind(
        agentId,
        hostname,
        os,
        arch,
        labelsJson,
        nowIso,
        nowIso,
        nowIso,
        instanceId,
        lastSeq,
        latestCollectedAt,
        healthStatus,
        healthJson,
        capabilitiesJson,
        nowIso
      )
    )

    // 分钟桶：同一批内按 bucket 取最新快照，最多写 MAX_METRIC_BUCKETS 个桶（单批窗口 ≤30s 时通常 1-2 个）
    const bucketMap = new Map<string, SnapshotLike>()
    for (const snapshot of snapshots) {
      bucketMap.set(minuteBucket(snapshot.collected_at, nowIso), snapshot)
    }
    const buckets = Array.from(bucketMap.entries())
      .sort((a, b) => (a[0] < b[0] ? 1 : -1))
      .slice(0, MAX_METRIC_BUCKETS)

    for (const [bucketTs, snapshot] of buckets) {
      const throughput = physicalThroughput(snapshot)
      statements.push(
        env.DB.prepare(
          `INSERT INTO metrics_1m (
             agent_id, bucket_ts, cpu_usage_ratio, cpu_iowait_ratio, cpu_steal_ratio,
             memory_usage_ratio, memory_used_bytes, memory_cached_bytes, swap_used_bytes,
             load_average_1m, receive_bytes_per_second, transmit_bytes_per_second, health_status
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (agent_id, bucket_ts) DO UPDATE SET
             cpu_usage_ratio = excluded.cpu_usage_ratio,
             cpu_iowait_ratio = excluded.cpu_iowait_ratio,
             cpu_steal_ratio = excluded.cpu_steal_ratio,
             memory_usage_ratio = excluded.memory_usage_ratio,
             memory_used_bytes = excluded.memory_used_bytes,
             memory_cached_bytes = excluded.memory_cached_bytes,
             swap_used_bytes = excluded.swap_used_bytes,
             load_average_1m = excluded.load_average_1m,
             receive_bytes_per_second = excluded.receive_bytes_per_second,
             transmit_bytes_per_second = excluded.transmit_bytes_per_second,
             health_status = excluded.health_status`
        ).bind(
          agentId,
          bucketTs,
          snapshot.cpu?.total?.usage_ratio ?? null,
          snapshot.cpu?.total?.iowait_ratio ?? null,
          snapshot.cpu?.total?.steal_ratio ?? null,
          snapshot.memory?.usage_ratio ?? null,
          snapshot.memory?.used_bytes ?? null,
          snapshot.memory?.cached_bytes ?? null,
          snapshot.memory?.swap_used_bytes ?? null,
          snapshot.load?.average_1m ?? null,
          throughput.receive,
          throughput.transmit,
          snapshot.health?.status ?? 'unknown'
        )
      )
    }

    await env.DB.batch(statements)

    return jsonResponse(
      {
        schema_version: SCHEMA_VERSION,
        status: 'accepted',
        batch_id: batchId,
        accepted: snapshotCount,
        duplicates: 0,
        rejected: [],
        server_time: nowIso,
      },
      200,
      noStore
    )
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return errorResponse('internal', `D1 存储写入失败: ${message}`, 500, true, noStore)
  }
}
