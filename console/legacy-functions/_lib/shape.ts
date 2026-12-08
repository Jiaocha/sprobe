// 只读接口的字段脱敏、聚合与口径实现
// 口径来源：docs/frontend/sprobe_v1_2.md 6.2（392-396）、6.3（543-546）、6.4（599-601）

import type { AgentRow, NetworkInterfaceLike, SnapshotLike } from './types'

/** 公开视图允许透传的标签键（6.2 display_name/labels 白名单） */
export const PUBLIC_LABEL_KEYS = ['env', 'role', 'region', 'display_name'] as const

export function parseLabels(labelsJson: string | null | undefined): Record<string, string> {
  if (!labelsJson) return {}
  try {
    const parsed = JSON.parse(labelsJson) as unknown
    if (!parsed || typeof parsed !== 'object') return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string') out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

export function filterLabels(labels: Record<string, string>, view: 'public' | 'full'): Record<string, string> {
  if (view === 'full') return labels
  const out: Record<string, string> = {}
  for (const key of PUBLIC_LABEL_KEYS) {
    if (Object.prototype.hasOwnProperty.call(labels, key)) out[key] = labels[key]
  }
  return out
}

/** 脱敏显示名：labels.display_name > node-<短 ID>（6.2 要求不默认暴露完整 hostname） */
export function displayNameFor(agentId: string, labels: Record<string, string>): string {
  const fromLabel = labels.display_name
  if (fromLabel && fromLabel.trim()) return fromLabel.trim()
  const compact = agentId.replace(/-/g, '')
  return `node-${compact.slice(0, 8)}`
}

/** 物理网卡吞吐汇总：class === 'physical' 且无 master（4.7.2 / 6.4） */
export function physicalThroughput(snapshot: SnapshotLike | null | undefined): {
  receive: number | null
  transmit: number | null
  interfaceCount: number
} {
  const interfaces: NetworkInterfaceLike[] = snapshot?.network?.interfaces ?? []
  let receive = 0
  let transmit = 0
  let count = 0
  let hasReceive = false
  let hasTransmit = false
  for (const iface of interfaces) {
    if (iface?.class !== 'physical') continue
    if (iface.master) continue
    count += 1
    if (typeof iface.receive_bytes_per_second === 'number') {
      receive += iface.receive_bytes_per_second
      hasReceive = true
    }
    if (typeof iface.transmit_bytes_per_second === 'number') {
      transmit += iface.transmit_bytes_per_second
      hasTransmit = true
    }
  }
  return {
    receive: count > 0 && hasReceive ? receive : null,
    transmit: count > 0 && hasTransmit ? transmit : null,
    interfaceCount: count,
  }
}

/** 磁盘聚合吞吐（公开详情只暴露聚合值，不含设备名） */
export function diskAggregate(snapshot: SnapshotLike | null | undefined): {
  read_bytes_per_second: number | null
  write_bytes_per_second: number | null
  utilization_ratio: number | null
} {
  const items = snapshot?.disks?.items ?? []
  let read = 0
  let write = 0
  let hasRead = false
  let hasWrite = false
  let util: number | null = null
  for (const raw of items) {
    const item = raw as Record<string, unknown>
    if (typeof item.read_bytes_per_second === 'number') {
      read += item.read_bytes_per_second
      hasRead = true
    }
    if (typeof item.write_bytes_per_second === 'number') {
      write += item.write_bytes_per_second
      hasWrite = true
    }
    if (typeof item.utilization_ratio === 'number') {
      util = util === null ? item.utilization_ratio : Math.max(util, item.utilization_ratio)
    }
  }
  return {
    read_bytes_per_second: hasRead ? read : null,
    write_bytes_per_second: hasWrite ? write : null,
    utilization_ratio: util,
  }
}

/** 磁盘使用率取文件系统最大值（用于总览 KPI，与后端 disk_space 检查口径一致） */
export function maxFilesystemUsage(snapshot: SnapshotLike | null | undefined): number | null {
  const items = snapshot?.filesystems?.items ?? []
  let max: number | null = null
  for (const raw of items) {
    const item = raw as Record<string, unknown>
    if (typeof item.usage_ratio === 'number') max = max === null ? item.usage_ratio : Math.max(max, item.usage_ratio)
  }
  return max
}

/** 分钟桶：collected_at → 'YYYY-MM-DDTHH:MM:00Z'（UTC） */
export function minuteBucket(iso: string | undefined | null, fallbackIso: string): string {
  const source = iso || fallbackIso
  const date = new Date(source)
  const base = Number.isNaN(date.getTime()) ? new Date(fallbackIso) : date
  return `${base.toISOString().slice(0, 16)}:00Z`
}

/** 在线判定：now - max(last_push_at, last_heartbeat_at) <= 90s（6.2 394） */
export function isOnline(row: Pick<AgentRow, 'last_push_at' | 'last_heartbeat_at'>, nowMs: number): boolean {
  const stamps = [row.last_push_at, row.last_heartbeat_at]
    .filter((v): v is string => typeof v === 'string' && v.length > 0)
    .map((v) => Date.parse(v))
    .filter((v) => !Number.isNaN(v))
  if (stamps.length === 0) return false
  const latest = Math.max(...stamps)
  return nowMs - latest <= 90_000
}

export function latestActivityAt(row: Pick<AgentRow, 'last_push_at' | 'last_heartbeat_at' | 'last_seen'>): string | null {
  const candidates = [row.last_push_at, row.last_heartbeat_at, row.last_seen]
    .filter((v): v is string => typeof v === 'string' && v.length > 0)
  if (candidates.length === 0) return null
  let best = candidates[0]
  for (const candidate of candidates) {
    if (Date.parse(candidate) > Date.parse(best)) best = candidate
  }
  return best
}

export function kpisOf(snapshot: SnapshotLike | null | undefined): {
  cpu_usage_ratio: number | null
  memory_usage_ratio: number | null
  load_average_1m: number | null
  uptime_seconds: number | null
} {
  const cpu = snapshot?.cpu?.total?.usage_ratio
  const memory = snapshot?.memory?.usage_ratio
  const load = snapshot?.load?.average_1m
  const uptime = snapshot?.uptime?.host_seconds
  return {
    cpu_usage_ratio: typeof cpu === 'number' ? cpu : null,
    memory_usage_ratio: typeof memory === 'number' ? memory : null,
    load_average_1m: typeof load === 'number' ? load : null,
    uptime_seconds: typeof uptime === 'number' ? uptime : null,
  }
}

/** 健康告警归类（6.2 395：cpu_saturation / memory_pressure / disk_space） */
export function alertFlagsOf(snapshot: SnapshotLike | null | undefined): {
  cpu_high: boolean
  memory_high: boolean
  disk_high: boolean
} {
  const checks = snapshot?.health?.checks ?? []
  let cpu = false
  let memory = false
  let disk = false
  for (const check of checks) {
    const id = String(check?.id ?? '')
    const status = String(check?.status ?? 'ok')
    if (status === 'ok') continue
    if (id === 'cpu_saturation') cpu = true
    else if (id === 'memory_pressure') memory = true
    else if (id === 'disk_space' || id.startsWith('disk_space:')) disk = true
  }
  return { cpu_high: cpu, memory_high: memory, disk_high: disk }
}

function sectionMeta(section: Record<string, unknown> | undefined): Record<string, unknown> {
  const meta: Record<string, unknown> = {}
  if (!section) return meta
  for (const key of ['status', 'quality', 'sampled_at', 'age_seconds', 'errors']) {
    if (key in section) meta[key] = section[key]
  }
  return meta
}

/**
 * 公开详情的快照投影（6.3 546 白名单）：
 * 保留 agent.os/arch、host.os_name/architecture、health、cpu.total、memory、
 * filesystems 容量与使用率、disks 聚合吞吐、network 分类速率、load、uptime；
 * 剔除 hostname、kernel、processes、mountpoint、接口名、PID。
 */
export function publicSnapshotProjection(snapshot: SnapshotLike): Record<string, unknown> {
  const labels = filterLabels(snapshot.agent?.labels ?? {}, 'public')
  const projected: Record<string, unknown> = {
    schema_version: snapshot.schema_version ?? '1.0',
    snapshot_id: snapshot.snapshot_id,
    sequence: snapshot.sequence,
    collected_at: snapshot.collected_at,
    agent: {
      agent_id: snapshot.agent?.agent_id,
      os: snapshot.agent?.os,
      arch: snapshot.agent?.arch,
      labels,
    },
    host: {
      os_name: snapshot.host?.os_name ?? null,
      architecture: snapshot.host?.architecture ?? null,
    },
    collection: {
      interval_seconds: snapshot.collection?.interval_seconds,
      warmup: snapshot.collection?.warmup,
      partial: snapshot.collection?.partial,
      capabilities: snapshot.collection?.capabilities ?? {},
      ...(snapshot.collection?.unsupported_reasons
        ? { unsupported_reasons: snapshot.collection.unsupported_reasons }
        : {}),
    },
    cpu: {
      ...sectionMeta(snapshot.cpu as Record<string, unknown> | undefined),
      logical_count: snapshot.cpu?.logical_count ?? null,
      physical_count: snapshot.cpu?.physical_count ?? null,
      total: snapshot.cpu?.total ?? null,
      cores: (snapshot.cpu?.cores ?? []).map((core) => {
        const item = core as Record<string, unknown>
        return {
          cpu: item.cpu,
          usage_ratio: item.usage_ratio ?? null,
          idle_ratio: item.idle_ratio ?? null,
          iowait_ratio: item.iowait_ratio ?? null,
          steal_ratio: item.steal_ratio ?? null,
        }
      }),
    },
    memory: {
      ...sectionMeta(snapshot.memory as Record<string, unknown> | undefined),
      available_source: snapshot.memory?.available_source ?? null,
      total_bytes: snapshot.memory?.total_bytes ?? null,
      available_bytes: snapshot.memory?.available_bytes ?? null,
      used_bytes: snapshot.memory?.used_bytes ?? null,
      free_bytes: snapshot.memory?.free_bytes ?? null,
      cached_bytes: snapshot.memory?.cached_bytes ?? null,
      buffers_bytes: snapshot.memory?.buffers_bytes ?? null,
      usage_ratio: snapshot.memory?.usage_ratio ?? null,
      swap_total_bytes: snapshot.memory?.swap_total_bytes ?? null,
      swap_used_bytes: snapshot.memory?.swap_used_bytes ?? null,
      swap_free_bytes: snapshot.memory?.swap_free_bytes ?? null,
      swap_usage_ratio: snapshot.memory?.swap_usage_ratio ?? null,
    },
    filesystems: {
      ...sectionMeta(snapshot.filesystems as Record<string, unknown> | undefined),
      truncated: snapshot.filesystems?.truncated ?? false,
      items: (snapshot.filesystems?.items ?? []).map((raw) => {
        const item = raw as Record<string, unknown>
        return {
          fstype: item.fstype ?? null,
          read_only: item.read_only ?? null,
          total_bytes: item.total_bytes ?? null,
          used_bytes: item.used_bytes ?? null,
          free_bytes: item.free_bytes ?? null,
          available_bytes: item.available_bytes ?? null,
          usage_ratio: item.usage_ratio ?? null,
          inodes_usage_ratio: item.inodes_usage_ratio ?? null,
          stale: item.stale ?? null,
        }
      }),
    },
    disks: {
      ...sectionMeta(snapshot.disks as Record<string, unknown> | undefined),
      truncated: snapshot.disks?.truncated ?? false,
      aggregate: diskAggregate(snapshot),
    },
    network: {
      ...sectionMeta(snapshot.network as Record<string, unknown> | undefined),
      truncated: snapshot.network?.truncated ?? false,
      aggregate: physicalThroughput(snapshot),
      interfaces: (snapshot.network?.interfaces ?? []).map((iface) => ({
        class: iface.class ?? null,
        up: iface.up ?? null,
        speed_bytes_per_second: iface.speed_bytes_per_second ?? null,
        receive_bytes_per_second: iface.receive_bytes_per_second ?? null,
        transmit_bytes_per_second: iface.transmit_bytes_per_second ?? null,
      })),
    },
    load: {
      ...sectionMeta(snapshot.load as Record<string, unknown> | undefined),
      average_1m: snapshot.load?.average_1m ?? null,
      average_5m: snapshot.load?.average_5m ?? null,
      average_15m: snapshot.load?.average_15m ?? null,
      average_1m_per_core: snapshot.load?.average_1m_per_core ?? null,
      processes_running: snapshot.load?.processes_running ?? null,
      processes_blocked: snapshot.load?.processes_blocked ?? null,
      processor_queue_length: snapshot.load?.processor_queue_length ?? null,
    },
    uptime: {
      ...sectionMeta(snapshot.uptime as Record<string, unknown> | undefined),
      host_seconds: snapshot.uptime?.host_seconds ?? null,
      host_boot_time: snapshot.uptime?.host_boot_time ?? null,
      agent_seconds: snapshot.uptime?.agent_seconds ?? null,
      clock_adjusted: snapshot.uptime?.clock_adjusted ?? null,
    },
    health: {
      status: snapshot.health?.status ?? 'unknown',
      status_code: snapshot.health?.status_code ?? 3,
      since: snapshot.health?.since ?? null,
      recovered_at: snapshot.health?.recovered_at ?? null,
      checks: (snapshot.health?.checks ?? []).map((check) => ({
        id: String(check?.id ?? '').split(':')[0],
        status: check?.status ?? 'unknown',
        severity: check?.severity ?? 'info',
        message: `check ${String(check?.id ?? '').split(':')[0]}`,
        since: check?.since ?? null,
      })),
    },
    events: [],
  }
  return projected
}
