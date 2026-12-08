// Cloudflare Pages Functions: GET /api/readonly/nodes/{agent_id}
// 口径：docs/frontend/sprobe_v1_2.md 6.3（398-546）
// - view=public 需 PUBLIC_DETAIL=true，否则 403 public_detail_disabled（不用空快照伪装）
// - view=full 需认证；public 视图按白名单投影，剔除 hostname/kernel/processes/mountpoint/接口名/PID
// - include=history 追加 metrics_1m 序列，不改变主结构

import { cacheHeaders, errorResponse, getParams, jsonResponse, resolveView } from '../../../_lib/http'
import { loadHistory } from '../../../_lib/history'
import { publicSnapshotProjection } from '../../../_lib/shape'
import type { AgentSnapshotRow, Env, PagesFunction, SnapshotLike } from '../../../_lib/types'

function parseSnapshot(json: string | null): SnapshotLike | null {
  if (!json) return null
  try {
    const parsed = JSON.parse(json) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as SnapshotLike) : null
  } catch {
    return null
  }
}

export const onRequestGet: PagesFunction<Env> = async (context) => {
  const { request, env } = context
  const decision = resolveView(request, env)
  if (decision.error) return decision.error
  const view = decision.view
  const headers = cacheHeaders(view, 'detail')

  const agentId = getParams(context).agent_id
  if (!agentId) {
    return errorResponse('invalid_query', '缺少 agent_id 路径参数', 400, false, headers)
  }

  if (view === 'public' && String(env.PUBLIC_DETAIL || '').toLowerCase() !== 'true') {
    return errorResponse('public_detail_disabled', '该部署未开启公开单机详情', 403, false, headers)
  }

  const include = (new URL(request.url).searchParams.get('include') || '').toLowerCase()
  if (include && include !== 'history') {
    return errorResponse('invalid_query', 'include 目前仅支持 history', 400, false, headers)
  }

  let row: AgentSnapshotRow | null
  try {
    row = await env.DB.prepare(
      `SELECT a.*, s.snapshot_json
         FROM agents a
         LEFT JOIN snapshots_latest s ON s.agent_id = a.agent_id
        WHERE a.agent_id = ?`
    )
      .bind(agentId)
      .first<AgentSnapshotRow>()
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return errorResponse('internal', `D1 查询失败: ${message}`, 500, true, headers)
  }

  if (!row) {
    return errorResponse('not_found', `主机 ${agentId} 不存在`, 404, false, headers)
  }

  const snapshot = parseSnapshot(row.snapshot_json)
  if (!snapshot) {
    return errorResponse('upstream_unavailable', '该主机尚无已入库快照', 503, true, headers)
  }

  const nowMs = Date.now()
  const pushStamps = [row.last_push_at, row.last_heartbeat_at]
    .filter((v): v is string => typeof v === 'string' && v.length > 0)
    .map((v) => Date.parse(v))
    .filter((v) => !Number.isNaN(v))
  const online = pushStamps.length > 0 && nowMs - Math.max(...pushStamps) <= 90_000

  const payload: Record<string, unknown> = {
    schema_version: '1.0',
    generated_at: new Date(nowMs).toISOString(),
    view,
    agent_runtime: {
      online,
      last_push_at: row.last_push_at,
      last_heartbeat_at: row.last_heartbeat_at,
      wal_snapshots: row.wal_snapshots,
    },
    snapshot: view === 'full' ? snapshot : publicSnapshotProjection(snapshot),
  }

  if (include === 'history') {
    try {
      const history = await loadHistory(env, agentId, '1h', '60s')
      payload.history = {
        window: '1h',
        step: '60s',
        network_aggregation: 'physical_only',
        points: history.points,
        truncated: history.truncated,
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return errorResponse('internal', `历史序列查询失败: ${message}`, 500, true, headers)
    }
  }

  return jsonResponse(payload, 200, headers)
}
