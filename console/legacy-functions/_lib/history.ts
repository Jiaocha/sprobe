// metrics_1m 历史查询与步长聚合（overview 的 include=history 与 /history 端点共用）
// 口径：docs/frontend/sprobe_v1_2.md 6.4（548-601）

import type { Env } from './types'

export type WindowKey = '15m' | '1h' | '6h' | '24h'
export type StepKey = '60s' | '300s'

export const WINDOW_MS: Record<WindowKey, number> = {
  '15m': 15 * 60 * 1000,
  '1h': 60 * 60 * 1000,
  '6h': 6 * 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
}

export const STEP_SECONDS: Record<StepKey, number> = {
  '60s': 60,
  '300s': 300,
}

const MAX_POINTS = 2000

export interface HistoryPoint {
  ts: string
  cpu_usage_ratio: number | null
  cpu_iowait_ratio: number | null
  cpu_steal_ratio: number | null
  memory_usage_ratio: number | null
  memory_used_bytes: number | null
  memory_cached_bytes: number | null
  swap_used_bytes: number | null
  load_average_1m: number | null
  receive_bytes_per_second: number | null
  transmit_bytes_per_second: number | null
}

interface MetricsRow {
  bucket_ts: string
  cpu_usage_ratio: number | null
  cpu_iowait_ratio: number | null
  cpu_steal_ratio: number | null
  memory_usage_ratio: number | null
  memory_used_bytes: number | null
  memory_cached_bytes: number | null
  swap_used_bytes: number | null
  load_average_1m: number | null
  receive_bytes_per_second: number | null
  transmit_bytes_per_second: number | null
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function toPoint(row: MetricsRow, ts: string): HistoryPoint {
  return {
    ts,
    cpu_usage_ratio: num(row.cpu_usage_ratio),
    cpu_iowait_ratio: num(row.cpu_iowait_ratio),
    cpu_steal_ratio: num(row.cpu_steal_ratio),
    memory_usage_ratio: num(row.memory_usage_ratio),
    memory_used_bytes: num(row.memory_used_bytes),
    memory_cached_bytes: num(row.memory_cached_bytes),
    swap_used_bytes: num(row.swap_used_bytes),
    load_average_1m: num(row.load_average_1m),
    receive_bytes_per_second: num(row.receive_bytes_per_second),
    transmit_bytes_per_second: num(row.transmit_bytes_per_second),
  }
}

/** 300s 步长按 5 分钟对齐（bucket_ts 形如 2026-11-21T01:00:00Z） */
export function floorTs(bucketTs: string, stepSeconds: number): string {
  if (stepSeconds <= 60) return bucketTs
  const parsed = new Date(bucketTs)
  if (Number.isNaN(parsed.getTime())) return bucketTs
  const bucketMs = stepSeconds * 1000
  const floored = Math.floor(parsed.getTime() / bucketMs) * bucketMs
  return new Date(floored).toISOString().slice(0, 19) + 'Z'
}

export async function loadHistory(
  env: Env,
  agentId: string,
  window: WindowKey,
  step: StepKey
): Promise<{ points: HistoryPoint[]; truncated: boolean }> {
  const nowMs = Date.now()
  const startIso = new Date(nowMs - WINDOW_MS[window]).toISOString().slice(0, 19) + 'Z'
  const stepSeconds = STEP_SECONDS[step]

  const result = await env.DB.prepare(
    `SELECT bucket_ts, cpu_usage_ratio, cpu_iowait_ratio, cpu_steal_ratio,
            memory_usage_ratio, memory_used_bytes, memory_cached_bytes, swap_used_bytes,
            load_average_1m, receive_bytes_per_second, transmit_bytes_per_second
       FROM metrics_1m
      WHERE agent_id = ? AND bucket_ts >= ?
      ORDER BY bucket_ts ASC
      LIMIT ?`
  )
    .bind(agentId, startIso, MAX_POINTS + 1)
    .all<MetricsRow>()

  const rows = result.results ?? []
  const truncated = rows.length > MAX_POINTS
  const usable = truncated ? rows.slice(0, MAX_POINTS) : rows

  if (stepSeconds <= 60) {
    return { points: usable.map((row) => toPoint(row, row.bucket_ts)), truncated }
  }

  // 聚合步长：同一 5 分钟桶内取最后一个样本（代表该桶末态，不插值、不补 0）
  const grouped = new Map<string, MetricsRow>()
  for (const row of usable) {
    grouped.set(floorTs(row.bucket_ts, stepSeconds), row)
  }
  const points = Array.from(grouped.entries())
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([ts, row]) => toPoint(row, ts))
  return { points, truncated }
}

export function isWindowKey(value: string): value is WindowKey {
  return value === '15m' || value === '1h' || value === '6h' || value === '24h'
}

export function isStepKey(value: string): value is StepKey {
  return value === '60s' || value === '300s'
}
