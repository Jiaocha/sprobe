import { defineStore } from 'pinia'
import { ref } from 'vue'
import { ApiError, deleteNodeApi, fetchNodeDetailApi, fetchOverviewApi, updateNodeApi } from '../api/client'
import type {
  NodeDetailResponse,
  NodeOverviewItem,
  NodeOverviewWireItem,
  OverviewSummary,
} from '../types/contract'
import { useAuthStore } from './auth'

const VIEW_MODE_KEY = 'sprobe_view_mode'
const DEMO_MODE_KEY = 'sprobe_demo_mode'
const DELETED_IDS_KEY = 'sprobe_deleted_node_ids'

export interface NodeFormData {
  agent_id?: string
  hostname: string
  display_name: string
  os: 'linux' | 'windows' | 'darwin'
  arch: string
  region: string
  group: string
  cycle_start_day: number
  monthly_limit_gib: number
}

export interface ApiFailureState {
  status: number
  code: string
  message: string
  at: string
}

function toNodeItem(wire: NodeOverviewWireItem): NodeOverviewItem {
  const extra = wire.console ?? {}
  return {
    agent_id: wire.agent_id,
    hostname: extra.hostname || wire.display_name,
    display_name: wire.display_name,
    os: wire.os,
    arch: wire.arch,
    labels: wire.labels || {},
    ip_address: extra.ip_address ?? null,
    ip_masked: Boolean(extra.ip_masked),
    host_ips: extra.host_ips ?? [],
    health_status: wire.health?.status ?? 'unknown',
    is_online: Boolean(wire.online),
    last_seen: extra.last_seen || wire.collected_at || new Date().toISOString(),
    cpu_usage_ratio: wire.kpis?.cpu_usage_ratio ?? null,
    cpu_logical_count: extra.cpu_logical_count ?? null,
    cpu_physical_count: extra.cpu_physical_count ?? null,
    memory_usage_ratio: wire.kpis?.memory_usage_ratio ?? null,
    memory_total_bytes: extra.memory_total_bytes ?? null,
    memory_used_bytes: extra.memory_used_bytes ?? null,
    disk_usage_ratio: extra.disk_usage_ratio ?? null,
    disk_total_bytes: extra.disk_total_bytes ?? null,
    disk_used_bytes: extra.disk_used_bytes ?? null,
    load_1m: wire.kpis?.load_average_1m ?? null,
    network_rx_bytes_per_sec: extra.network_rx_bytes_per_sec ?? null,
    network_tx_bytes_per_sec: extra.network_tx_bytes_per_sec ?? null,
    cycle_outbound_bytes: extra.cycle_outbound_bytes ?? null,
    cycle_limit_bytes: extra.cycle_limit_bytes ?? null,
    cycle_outbound_ratio: extra.cycle_outbound_ratio ?? null,
  }
}

export const useNodesStore = defineStore('nodes', () => {
  const nodes = ref<NodeOverviewItem[]>([])
  const summary = ref<OverviewSummary | null>(null)
  const isLive = ref(false)
  const isLoading = ref(false)
  const isDemoMode = ref(localStorage.getItem(DEMO_MODE_KEY) === 'true')
  const errorState = ref<ApiFailureState | null>(null)
  const lastUpdatedAt = ref<string | null>(null)
  const viewMode = ref<'cards' | 'table'>(
    (localStorage.getItem(VIEW_MODE_KEY) as 'cards' | 'table') || 'cards'
  )

  function getDeletedIds(): Set<string> {
    try {
      const raw = localStorage.getItem(DELETED_IDS_KEY)
      if (raw) {
        const arr = JSON.parse(raw)
        if (Array.isArray(arr)) return new Set(arr)
      }
    } catch (_) {}
    return new Set()
  }

  function setViewMode(mode: 'cards' | 'table') {
    viewMode.value = mode
    localStorage.setItem(VIEW_MODE_KEY, mode)
  }

  async function enableDemoMode() {
    isDemoMode.value = true
    localStorage.setItem(DEMO_MODE_KEY, 'true')
    errorState.value = null
    isLive.value = false
    const mod = await import('../mock/nodes')
    const deleted = getDeletedIds()
    nodes.value = mod.mockNodes.filter((n) => !deleted.has(n.agent_id))
  }

  async function disableDemoMode() {
    isDemoMode.value = false
    localStorage.removeItem(DEMO_MODE_KEY)
    await refreshOverview()
  }

  async function refreshOverview(signal?: AbortSignal) {
    if (isDemoMode.value) {
      const mod = await import('../mock/nodes')
      const deleted = getDeletedIds()
      if (nodes.value.length === 0) {
        nodes.value = mod.mockNodes.filter((n) => !deleted.has(n.agent_id))
      }
      isLive.value = false
      errorState.value = null
      return
    }

    const auth = useAuthStore()
    isLoading.value = true
    try {
      const data = await fetchOverviewApi(auth.token || null, signal)
      const deleted = getDeletedIds()
      nodes.value = data.nodes.filter((n) => !deleted.has(n.agent_id)).map(toNodeItem)
      summary.value = data.summary
      isLive.value = true
      errorState.value = null
      lastUpdatedAt.value = data.generated_at
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return
      }
      isLive.value = false
      if (err instanceof ApiError) {
        if (err.status === 401 && auth.isAdmin) {
          auth.logout()
        }
        errorState.value = {
          status: err.status,
          code: err.code,
          message: err.message,
          at: new Date().toISOString(),
        }
      } else {
        errorState.value = {
          status: 0,
          code: 'network_error',
          message: err instanceof Error ? err.message : '网络连接失败',
          at: new Date().toISOString(),
        }
      }
      // 严禁在 API 失败时静默回退至 mockNodes；仅保留 errorState 供界面清晰展示
    } finally {
      isLoading.value = false
    }
  }

  async function loadNodeDetail(
    agentId: string,
    signal?: AbortSignal
  ): Promise<{ detail: NodeDetailResponse | null; error: ApiFailureState | null; isDemo: boolean }> {
    if (isDemoMode.value) {
      const mod = await import('../mock/nodes')
      return { detail: mod.getMockNodeDetail(agentId), error: null, isDemo: true }
    }

    const auth = useAuthStore()
    const targetView = auth.isAdmin ? 'full' : 'public'
    try {
      const detail = await fetchNodeDetailApi(agentId, targetView, auth.token || null, signal)
      return { detail, error: null, isDemo: false }
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return { detail: null, error: null, isDemo: false }
      }
      if (err instanceof ApiError) {
        return {
          detail: null,
          error: {
            status: err.status,
            code: err.code,
            message: err.message,
            at: new Date().toISOString(),
          },
          isDemo: false,
        }
      }
      return {
        detail: null,
        error: {
          status: 0,
          code: 'network_error',
          message: err instanceof Error ? err.message : '网络请求失败',
          at: new Date().toISOString(),
        },
        isDemo: false,
      }
    }
  }

  function createLocalDemoNode(data: NodeFormData) {
    const limitBytes = (data.monthly_limit_gib || 1024) * 1024 * 1024 * 1024
    const item: NodeOverviewItem = {
      agent_id: data.agent_id || `demo-${Date.now().toString(36)}`,
      hostname: data.hostname || 'new-host',
      display_name: data.display_name || data.hostname || '未命名节点',
      os: data.os || 'linux',
      arch: data.arch || 'x86_64',
      labels: {
        region: data.region || 'US',
        group: data.group || '默认分组',
        env: 'demo',
      },
      health_status: 'ok',
      is_online: true,
      last_seen: new Date().toISOString(),
      cpu_usage_ratio: 0.12,
      memory_usage_ratio: 0.35,
      disk_usage_ratio: 0.28,
      load_1m: 0.45,
      network_rx_bytes_per_sec: 125000,
      network_tx_bytes_per_sec: 85000,
      cycle_outbound_bytes: Math.floor(limitBytes * 0.15),
      cycle_limit_bytes: limitBytes,
      cycle_outbound_ratio: 0.15,
    }
    nodes.value = [item, ...nodes.value]
  }

  function updateLocalNode(agentId: string, data: Partial<NodeFormData>) {
    const idx = nodes.value.findIndex((n) => n.agent_id === agentId)
    if (idx === -1) return
    const target = { ...nodes.value[idx]! }
    if (data.hostname !== undefined) target.hostname = data.hostname
    if (data.display_name !== undefined) target.display_name = data.display_name
    if (data.os !== undefined) target.os = data.os
    if (data.arch !== undefined) target.arch = data.arch
    if (data.region !== undefined || data.group !== undefined) {
      target.labels = {
        ...target.labels,
        ...(data.region !== undefined ? { region: data.region } : {}),
        ...(data.group !== undefined ? { group: data.group } : {}),
      }
    }
    if (data.monthly_limit_gib !== undefined) {
      const limitBytes = data.monthly_limit_gib * 1024 * 1024 * 1024
      target.cycle_limit_bytes = limitBytes
      if (target.cycle_outbound_bytes !== null && target.cycle_outbound_bytes !== undefined) {
        target.cycle_outbound_ratio = limitBytes > 0 ? target.cycle_outbound_bytes / limitBytes : 0
      }
    }
    nodes.value[idx] = target
  }

  async function updateNode(agentId: string, data: Partial<NodeFormData>): Promise<boolean> {
    const idx = nodes.value.findIndex((n) => n.agent_id === agentId)
    const prev = idx !== -1 ? { ...nodes.value[idx]! } : null
    updateLocalNode(agentId, data)

    if (isDemoMode.value) {
      return true
    }

    const auth = useAuthStore()
    if (!auth.token) {
      if (idx !== -1 && prev) nodes.value[idx] = prev
      errorState.value = {
        status: 401,
        code: 'unauthorized',
        message: '修改节点配置需要管理员鉴权',
        at: new Date().toISOString(),
      }
      return false
    }

    try {
      await updateNodeApi(agentId, data, auth.token)
      errorState.value = null
      return true
    } catch (err: unknown) {
      if (idx !== -1 && prev) {
        nodes.value[idx] = prev
      }
      if (err instanceof ApiError) {
        if (err.status === 401 && auth.isAdmin) {
          auth.logout()
        }
        errorState.value = {
          status: err.status,
          code: err.code,
          message: err.message,
          at: new Date().toISOString(),
        }
      } else {
        errorState.value = {
          status: 0,
          code: 'network_error',
          message: err instanceof Error ? err.message : '保存节点配置失败',
          at: new Date().toISOString(),
        }
      }
      return false
    }
  }

  function recomputeSummary(list: NodeOverviewItem[]) {
    if (!summary.value) return
    summary.value = {
      ...summary.value,
      total: list.length,
      online: list.filter((n) => n.is_online).length,
      offline: list.filter((n) => !n.is_online).length,
      health: {
        ok: list.filter((n) => n.health_status === 'ok').length,
        degraded: list.filter((n) => n.health_status === 'degraded').length,
        critical: list.filter((n) => n.health_status === 'critical').length,
        unknown: list.filter((n) => n.health_status === 'unknown').length,
      },
    }
  }

  async function deleteNode(agentId: string) {
    const next = nodes.value.filter((n) => n.agent_id !== agentId)
    nodes.value = next
    recomputeSummary(next)

    if (isDemoMode.value) {
      const deleted = getDeletedIds()
      deleted.add(agentId)
      localStorage.setItem(DELETED_IDS_KEY, JSON.stringify(Array.from(deleted)))
      return
    }

    const auth = useAuthStore()
    if (auth.token) {
      try {
        await deleteNodeApi(agentId, auth.token)
      } catch (err) {
        const deleted = getDeletedIds()
        deleted.add(agentId)
        localStorage.setItem(DELETED_IDS_KEY, JSON.stringify(Array.from(deleted)))
        if (err instanceof ApiError && err.status === 401 && auth.isAdmin) {
          auth.logout()
        }
      }
    }
  }

  async function resetDemoDefaults() {
    localStorage.removeItem(DELETED_IDS_KEY)
    await enableDemoMode()
  }

  return {
    nodes,
    summary,
    isLive,
    isLoading,
    isDemoMode,
    errorState,
    lastUpdatedAt,
    viewMode,
    setViewMode,
    enableDemoMode,
    disableDemoMode,
    refreshOverview,
    loadNodeDetail,
    createLocalDemoNode,
    updateLocalNode,
    updateNode,
    deleteNode,
    resetDemoDefaults,
  }
})
