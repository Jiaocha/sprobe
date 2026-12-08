// Cloudflare Pages Functions: GET /api/readonly/overview
// 口径：docs/frontend/sprobe_v1_2.md 6.1（335-340）/ 6.2（342-396）
// 响应统一信封：{schema_version, generated_at, view, summary, nodes, next_cursor}
// nodes 为文档字段 + `console` 扩展块（本版 UI 需要的历史遗留字段，public 视图不返回）

import { cacheHeaders, errorResponse, jsonResponse, resolveView } from '../../_lib/http'
import {
  alertFlagsOf,
  displayNameFor,
  filterLabels,
  isOnline,
  kpisOf,
  latestActivityAt,
  maxFilesystemUsage,
  parseLabels,
  physicalThroughput,
} from '../../_lib/shape'
import type { AgentSnapshotRow, Env, PagesFunction, SnapshotLike } from '../../_lib/types'

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 100
const VALID_HEALTH = new Set(['ok', 'degraded', 'critical', 'unknown'])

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
  const headers = cacheHeaders(view, 'overview')

  const url = new URL(request.url)
  const osFilter = (url.searchParams.get('os') || '').toLowerCase()
  const archFilter = (url.searchParams.get('arch') || '').toLowerCase()
  const healthFilter = (url.searchParams.get('health') || '').toLowerCase()
  if (healthFilter && !VALID_HEALTH.has(healthFilter)) {
    return errorResponse('invalid_query', 'health 只能是 ok/degraded/critical/unknown', 400, false, headers)
  }
  const labelFilters = url.searchParams
    .getAll('label')
    .map((raw) => raw.split(':'))
    .filter((pair) => pair.length === 2 && pair[0] && pair[1])
    .map(([key, value]) => [key.trim(), value.trim()] as const)

  const limitRaw = Number(url.searchParams.get('limit') || DEFAULT_LIMIT)
  const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.trunc(limitRaw), 1), MAX_LIMIT) : DEFAULT_LIMIT
  const cursor = (url.searchParams.get('cursor') || '').trim()

  let rows: AgentSnapshotRow[]
  try {
    const result = await env.DB.prepare(
      `SELECT a.*, s.snapshot_json
         FROM agents a
         LEFT JOIN snapshots_latest s ON s.agent_id = a.agent_id
        ORDER BY a.agent_id ASC`
    ).all<AgentSnapshotRow>()
    rows = result.results ?? []
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return errorResponse('internal', `D1 查询失败: ${message}`, 500, true, headers)
  }

  const nowMs = Date.now()
  const generatedAt = new Date(nowMs).toISOString()

  const summary = {
    total: 0,
    online: 0,
    offline: 0,
    health: { ok: 0, degraded: 0, critical: 0, unknown: 0 },
    alerts: { cpu_high: 0, memory_high: 0, disk_high: 0 },
  }

  interface Item {
    agent_id: string
    display_name: string
    os: string
    arch: string
    labels: Record<string, string>
    health: { status: string; since: string | null }
    kpis: ReturnType<typeof kpisOf>
    collected_at: string | null
    online: boolean
    console?: Record<string, unknown>
  }

  const matched: Item[] = []
  for (const row of rows) {
    const snapshot = parseSnapshot(row.snapshot_json)
    const labels = parseLabels(row.labels_json)
    const online = isOnline(row, nowMs)
    const status = VALID_HEALTH.has(row.health_status) ? row.health_status : 'unknown'

    if (osFilter && String(row.os).toLowerCase() !== osFilter) continue
    if (archFilter && String(row.arch).toLowerCase() !== archFilter) continue
    if (healthFilter && status !== healthFilter) continue
    if (labelFilters.length > 0) {
      const okAll = labelFilters.every(([key, value]) => labels[key] === value)
      if (!okAll) continue
    }

    const kpis = kpisOf(snapshot)
    const item: Item = {
      agent_id: row.agent_id,
      display_name: displayNameFor(row.agent_id, labels),
      os: row.os,
      arch: row.arch,
      labels: filterLabels(labels, view),
      health: { status, since: snapshot?.health?.since ?? null },
      kpis,
      collected_at: row.last_collected_at ?? snapshot?.collected_at ?? null,
      online,
    }

    if (view === 'full') {
      const throughput = physicalThroughput(snapshot)
      item.console = {
        hostname: row.display_name,
        last_seen: latestActivityAt(row),
        last_push_at: row.last_push_at,
        last_heartbeat_at: row.last_heartbeat_at,
        wal_snapshots: row.wal_snapshots,
        disk_usage_ratio: maxFilesystemUsage(snapshot),
        network_rx_bytes_per_sec: throughput.receive,
        network_tx_bytes_per_sec: throughput.transmit,
        physical_interface_count: throughput.interfaceCount,
        cycle_outbound_bytes: snapshot?.network?.cycle_outbound_bytes ?? null,
        cycle_limit_bytes: snapshot?.network?.cycle_limit_bytes ?? null,
        cycle_outbound_ratio: snapshot?.network?.cycle_outbound_ratio ?? null,
      }
    }

    summary.total += 1
    if (online) summary.online += 1
    else summary.offline += 1
    summary.health[status as keyof typeof summary.health] += 1
    if (online) {
      const flags = alertFlagsOf(snapshot)
      if (flags.cpu_high) summary.alerts.cpu_high += 1
      if (flags.memory_high) summary.alerts.memory_high += 1
      if (flags.disk_high) summary.alerts.disk_high += 1
    }
    matched.push(item)
  }

  const startIndex = cursor ? matched.findIndex((item) => item.agent_id > cursor) : 0
  const begin = startIndex < 0 ? matched.length : startIndex
  const page = matched.slice(begin, begin + limit)
  const hasMore = begin + limit < matched.length
  const nextCursor = hasMore && page.length > 0 ? page[page.length - 1].agent_id : null

  const payload = {
    schema_version: '1.0',
    generated_at: generatedAt,
    view,
    summary,
    nodes: page,
    next_cursor: nextCursor,
  }

  // ETag 基于「最新 collected_at + 本页节点数」，保证同代数据可命中 304（6.1 缓存矩阵）
  const etagSeed = `${page[page.length - 1]?.collected_at ?? 'empty'}-${page.length}-${view}`
  const etag = `W/"ov-${etagSeed.replace(/[^0-9A-Za-z]/g, '').slice(0, 32)}"`
  const merged = { ...headers, ETag: etag }
  const ifNoneMatch = request.headers.get('If-None-Match')
  if (ifNoneMatch && ifNoneMatch === etag) {
    return new Response(null, { status: 304, headers: merged })
  }

  return jsonResponse(payload, 200, merged)
}
