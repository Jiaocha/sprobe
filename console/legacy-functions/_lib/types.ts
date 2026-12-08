// 最小 D1 结构类型（不依赖全局 @cloudflare/workers-types 的加载）
// 与 @cloudflare/workers-types 的 D1Database 结构兼容，便于在 functions/ 内独立引用。

export interface D1Meta {
  duration?: number
  changes?: number
  rows_read?: number
  rows_written?: number
  last_row_id?: number
}

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>
  run(): Promise<{ success: boolean; meta?: D1Meta }>
  all<T = Record<string, unknown>>(): Promise<{ results: T[]; success: boolean; meta?: D1Meta }>
}

export interface D1DatabaseLike {
  prepare(sql: string): D1PreparedStatementLike
  batch(statements: D1PreparedStatementLike[]): Promise<unknown>
}

export interface Env {
  DB: D1DatabaseLike
  /** 上报共享令牌；为空表示不校验（本地开发） */
  INGEST_TOKEN?: string
  /** public | private（Cloudflare Access 模式下为 private） */
  ACCESS_MODE?: string
  /** 公开单机详情开关，'true' 时允许 view=public 访问节点详情 */
  PUBLIC_DETAIL?: string
  /** 本地调试用只读令牌（Authorization: Bearer <token>），生产不要设置 */
  READONLY_TOKEN?: string
  /** Cloudflare Access 应用 AUD，设置后对 JWT 的 aud 做兜底校验 */
  ACCESS_AUD?: string
}

export interface PagesContext<E> {
  request: Request
  env: E
  params: Record<string, string | string[]>
  waitUntil(promise: Promise<unknown>): void
  next(): Promise<Response>
}

export type PagesFunction<E> = (context: PagesContext<E>) => Response | Promise<Response>

// ── 快照中只读用到的结构（宽松类型，避免与契约逐字段重复维护） ──
export interface SnapshotSectionMeta {
  status?: string
  quality?: string
  sampled_at?: string
  age_seconds?: number
  errors?: Array<Record<string, unknown>>
}

export interface SnapshotSection extends SnapshotSectionMeta {
  truncated?: boolean
  [key: string]: unknown
}

export interface NetworkInterfaceLike {
  name?: string
  class?: string
  master?: string | null
  virtual?: boolean
  up?: boolean
  speed_bytes_per_second?: number | null
  receive_bytes_total?: number
  transmit_bytes_total?: number
  receive_errors_total?: number
  transmit_errors_total?: number
  receive_dropped_total?: number
  transmit_dropped_total?: number
  receive_bytes_per_second?: number | null
  transmit_bytes_per_second?: number | null
  receive_utilization_ratio?: number | null
  transmit_utilization_ratio?: number | null
}

export interface SnapshotLike {
  schema_version?: string
  snapshot_id?: string
  sequence?: number
  collected_at?: string
  agent?: {
    agent_id?: string
    instance_id?: string
    version?: string
    hostname?: string
    os?: string
    arch?: string
    labels?: Record<string, string>
  }
  host?: Record<string, unknown>
  collection?: {
    interval_seconds?: number
    warmup?: boolean
    partial?: boolean
    capabilities?: Record<string, boolean>
    unsupported_reasons?: Record<string, string>
  }
  cpu?: SnapshotSection & {
    logical_count?: number
    physical_count?: number
    total?: Record<string, number>
    cores?: Array<Record<string, unknown>>
  }
  memory?: SnapshotSection & Record<string, number | string | null>
  filesystems?: SnapshotSection & { items?: Array<Record<string, unknown>> }
  disks?: SnapshotSection & { items?: Array<Record<string, unknown>> }
  network?: SnapshotSection & {
    interfaces?: NetworkInterfaceLike[]
    cycle_outbound_bytes?: number
    cycle_limit_bytes?: number
    cycle_outbound_ratio?: number
  }
  load?: SnapshotSection & Record<string, number | null>
  processes?: SnapshotSection & Record<string, unknown>
  uptime?: SnapshotSection & Record<string, number | string | boolean>
  health?: {
    status?: string
    status_code?: number
    since?: string | null
    recovered_at?: string | null
    checks?: Array<{
      id?: string
      status?: string
      severity?: string
      message?: string
      observed?: number | null
      threshold?: number | null
      since?: string
    }>
  }
  events?: Array<Record<string, unknown>>
}

export interface AgentRow {
  agent_id: string
  display_name: string
  os: string
  arch: string
  labels_json: string
  first_seen: string
  last_seen: string
  last_push_at: string | null
  last_heartbeat_at: string | null
  wal_snapshots: number
  last_instance_id: string | null
  last_sequence: number
  last_collected_at: string | null
  health_status: string
  health_json: string | null
  capabilities_json: string | null
  updated_at: string
}

export interface AgentSnapshotRow extends AgentRow {
  snapshot_json: string | null
}
