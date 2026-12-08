// Cloudflare Pages Functions: POST /api/v1/heartbeat（形态 B）
// 口径：docs/backend/rust_v1_3.md 4.8、契约 HeartbeatRequest
// 关键：心跳可能先于首个 ingest 到达，必须 upsert 而不是 UPDATE

import { errorResponse, jsonResponse, SCHEMA_VERSION } from '../../_lib/http'
import type { Env, PagesFunction } from '../../_lib/types'

const VALID_HEALTH = new Set(['ok', 'degraded', 'critical', 'unknown'])

interface HeartbeatBody {
  schema_version?: string
  agent_id?: string
  instance_id?: string
  sent_at?: string
  uptime_seconds?: number
  ready?: boolean
  warmup?: boolean
  health_status?: string
  health_status_code?: number
  last_sequence?: number
  wal_snapshots?: number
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

  let body: HeartbeatBody
  try {
    const parsed = JSON.parse(await request.text()) as unknown
    if (!parsed || typeof parsed !== 'object') throw new Error('不是 JSON 对象')
    body = parsed as HeartbeatBody
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return errorResponse('invalid_json', `JSON 语法解析失败: ${message}`, 400, false, noStore)
  }

  if (body.schema_version !== SCHEMA_VERSION) {
    return errorResponse(
      'unsupported_schema',
      `不支持的 schema_version: ${String(body.schema_version)}，当前仅支持 ${SCHEMA_VERSION}`,
      400,
      false,
      noStore
    )
  }
  if (typeof body.agent_id !== 'string' || !body.agent_id) {
    return errorResponse('validation_failed', '缺少 agent_id', 422, false, noStore)
  }
  if (typeof body.instance_id !== 'string' || !body.instance_id) {
    return errorResponse('validation_failed', '缺少 instance_id', 422, false, noStore)
  }
  if (typeof body.sent_at !== 'string' || Number.isNaN(Date.parse(body.sent_at))) {
    return errorResponse('validation_failed', '缺少合法 sent_at', 422, false, noStore)
  }
  const walSnapshots = Number.isInteger(body.wal_snapshots) && (body.wal_snapshots as number) >= 0
    ? (body.wal_snapshots as number)
    : 0
  const lastSequence = Number.isInteger(body.last_sequence) && (body.last_sequence as number) >= 0
    ? (body.last_sequence as number)
    : 0
  const healthStatus = VALID_HEALTH.has(String(body.health_status)) ? String(body.health_status) : 'unknown'
  const nowIso = new Date().toISOString()
  const shortId = body.agent_id.replace(/-/g, '').slice(0, 8)

  try {
    // upsert：心跳先到（尚无 ingest）时先建占位行，避免 rowcount=0 静默丢弃
    await env.DB.prepare(
      `INSERT INTO agents (
         agent_id, display_name, os, arch, labels_json, first_seen, last_seen,
         last_heartbeat_at, wal_snapshots, last_instance_id, last_sequence,
         health_status, updated_at
       ) VALUES (?, ?, 'unknown', 'unknown', '{}', ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (agent_id) DO UPDATE SET
         last_seen = excluded.last_seen,
         last_heartbeat_at = excluded.last_heartbeat_at,
         wal_snapshots = excluded.wal_snapshots,
         last_instance_id = excluded.last_instance_id,
         last_sequence = CASE
           WHEN excluded.last_sequence > agents.last_sequence THEN excluded.last_sequence
           ELSE agents.last_sequence
         END,
         health_status = excluded.health_status,
         updated_at = excluded.updated_at`
    )
      .bind(
        body.agent_id,
        `node-${shortId}`,
        nowIso,
        nowIso,
        body.sent_at,
        walSnapshots,
        body.instance_id,
        lastSequence,
        healthStatus,
        nowIso
      )
      .run()

    return jsonResponse(
      {
        schema_version: SCHEMA_VERSION,
        status: 'ok',
        server_time: nowIso,
      },
      200,
      noStore
    )
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return errorResponse('internal', `D1 心跳写入失败: ${message}`, 500, true, noStore)
  }
}
