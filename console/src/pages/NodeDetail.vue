<script setup lang="ts">
import { ref, computed, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import {
  Activity,
  AlertCircle,
  ArrowLeft,
  Cpu,
  Database,
  Edit2,
  Gauge,
  HardDrive,
  Lock,
  Network,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from 'lucide-vue-next'
import type { NodeDetailResponse } from '../types/contract'
import { useAuthStore } from '../stores/auth'
import { useNodesStore, type ApiFailureState, type NodeFormData } from '../stores/nodes'
import { useSettingsStore } from '../stores/settings'
import { usePolling } from '../composables/usePolling'
import { useNodeHistory } from '../composables/useNodeHistory'
import { formatBytes, formatDuration, formatRatio, formatSpeed, getRegionBadge } from '../utils/format'
import DemoBanner from '../components/DemoBanner.vue'
import LineChart from '../components/charts/LineChart.vue'
import QuotaProgress from '../components/QuotaProgress.vue'
import LatencyMatrix from '../components/LatencyMatrix.vue'
import ServerModal from '../components/ServerModal.vue'

const route = useRoute()
const router = useRouter()
const auth = useAuthStore()
const store = useNodesStore()
const settingsStore = useSettingsStore()

const hideGuestNoise = computed(
  () => !auth.isAdmin && settingsStore.settings.guestPolicy?.hideInternalMetrics !== false
)
const hideNodeIp = computed(
  () => !auth.isAdmin && Boolean(settingsStore.settings.guestPolicy?.hideNodeIp)
)
const activeTab = ref<'charts' | 'infra' | 'extra'>('charts')
watch(hideGuestNoise, (hidden) => {
  if (hidden) activeTab.value = 'charts'
})

const agentId = computed(() => String(route.params.id || ''))
const detail = ref<NodeDetailResponse | null>(null)
const errorState = ref<ApiFailureState | null>(null)
const isLoading = ref(true)
const isEditModalOpen = ref(false)
const editingNode = ref<Partial<NodeFormData> | undefined>(undefined)

const { points, pushSnapshot } = useNodeHistory(20)

async function loadDetail(signal?: AbortSignal) {
  if (!agentId.value) return
  isLoading.value = true
  const res = await store.loadNodeDetail(agentId.value, signal)
  isLoading.value = false

  if (res.error) {
    if (res.error.status === 401) {
      await router.replace({ path: '/login', query: { redirect: `/nodes/${agentId.value}` } })
      return
    }
    errorState.value = res.error
    return
  }

  if (res.detail) {
    errorState.value = null
    detail.value = res.detail
    pushSnapshot(res.detail.snapshot)
  }
}

const { refresh } = usePolling((signal) => loadDetail(signal), 10_000)

watch(
  () => auth.isAdmin,
  () => {
    if (!store.isDemoMode) {
      void loadDetail()
    }
  }
)

const snap = computed(() => detail.value?.snapshot ?? null)
const regionBadge = computed(() => getRegionBadge(snap.value?.agent?.labels))
const copiedIp = ref(false)

function copyDetailIp(ip: string) {
  void navigator.clipboard?.writeText(ip)
  copiedIp.value = true
  setTimeout(() => {
    copiedIp.value = false
  }, 1500)
}

const diskCapacitySummary = computed(() => {
  const items = snap.value?.filesystems?.items || []
  const ignored = new Set([
    'tmpfs',
    'devtmpfs',
    'overlay',
    'squashfs',
    'proc',
    'sysfs',
    'nfs',
    'nfs4',
    'cifs',
    'smbfs',
    'fuse.lxcfs',
    'iso9660',
  ])
  const byVol = new Map<string, (typeof items)[number]>()
  for (const fs of items) {
    if (!fs || fs.read_only || fs.total_bytes <= 0) continue
    if (ignored.has((fs.fstype || '').toLowerCase())) continue
    const key = (fs.volume_id || fs.device || fs.mountpoint || '').trim()
    if (!key) continue
    const prev = byVol.get(key)
    if (!prev || fs.mountpoint === '/' || (prev.mountpoint !== '/' && fs.total_bytes > prev.total_bytes)) {
      byVol.set(key, fs)
    }
  }
  const chosen = Array.from(byVol.values())
  if (chosen.length === 0) return null
  const totalBytes = chosen.reduce((acc, item) => acc + item.total_bytes, 0)
  const usedBytes = chosen.reduce((acc, item) => acc + Math.max(0, item.used_bytes), 0)
  return totalBytes > 0 ? { totalBytes, usedBytes } : null
})

const effectiveDiskSummary = computed(() => {
  const rtTotal = detail.value?.agent_runtime?.disk_total_bytes
  const rtUsed = detail.value?.agent_runtime?.disk_used_bytes
  if (typeof rtTotal === 'number' && rtTotal > 0) {
    return { totalBytes: rtTotal, usedBytes: Math.max(0, rtUsed ?? 0) }
  }
  return diskCapacitySummary.value
})
const chartLabels = computed(() => points.value.map((p) => p.time))
const cpuMemSeries = computed(() => [
  { name: 'CPU %', color: '#2563eb', values: points.value.map((p) => p.cpu) },
  { name: '内存 %', color: '#7c3aed', values: points.value.map((p) => p.mem) },
])
const netSeries = computed(() => [
  {
    name: '下行 KB/s',
    color: '#0284c7',
    values: points.value.map((p) => (p.rx !== null ? Number((p.rx / 1024).toFixed(1)) : null)),
  },
  {
    name: '上行 KB/s',
    color: '#059669',
    values: points.value.map((p) => (p.tx !== null ? Number((p.tx / 1024).toFixed(1)) : null)),
  },
])

function openEditModal() {
  if (!snap.value) return
  auth.requireAdmin(() => {
    const s = snap.value!
    const overviewNode = store.nodes.find((n) => n.agent_id === s.agent.agent_id)
    editingNode.value = {
      agent_id: s.agent.agent_id,
      hostname: s.agent.hostname || s.host?.hostname || overviewNode?.hostname || s.agent.agent_id,
      display_name:
        s.agent.labels?.display_name || overviewNode?.display_name || s.host?.hostname || s.agent.agent_id,
      os: (s.agent.os as 'linux' | 'windows' | 'darwin') || 'linux',
      arch: s.agent.arch || 'x86_64',
      region: s.agent.labels?.region || overviewNode?.labels?.region || 'US-West',
      group: s.agent.labels?.group || overviewNode?.labels?.group || '默认集群',
      cycle_start_day: 1,
      monthly_limit_gib: s.network?.cycle_limit_bytes
        ? Math.round(s.network.cycle_limit_bytes / (1024 ** 3))
        : 1024,
    }
    isEditModalOpen.value = true
  }, '编辑节点信息需要管理员权限。')
}

async function handleSaveEdit(data: NodeFormData) {
  if (!data.agent_id) return
  const ok = await store.updateNode(data.agent_id, data)
  if (!ok && !store.isDemoMode) {
    return
  }
  if (detail.value?.snapshot) {
    const cur = detail.value.snapshot
    const nextLabels = {
      ...(cur.agent.labels || {}),
      display_name: data.display_name || cur.agent.labels?.display_name || cur.agent.agent_id,
      ...(data.region ? { region: data.region } : {}),
      ...(data.group ? { group: data.group } : {}),
    }
    const limitBytes =
      typeof data.monthly_limit_gib === 'number'
        ? Math.round(data.monthly_limit_gib * 1024 * 1024 * 1024)
        : cur.network.cycle_limit_bytes
    const outBytes = cur.network.cycle_outbound_bytes ?? null
    detail.value = {
      ...detail.value,
      snapshot: {
        ...cur,
        agent: {
          ...cur.agent,
          hostname: data.hostname || cur.agent.hostname,
          os: data.os || cur.agent.os,
          arch: data.arch || cur.agent.arch,
          labels: nextLabels,
        },
        network: {
          ...cur.network,
          cycle_limit_bytes: limitBytes ?? null,
          cycle_outbound_ratio:
            outBytes !== null && limitBytes && limitBytes > 0 ? outBytes / limitBytes : cur.network.cycle_outbound_ratio,
        },
      },
    }
  }
  if (!store.isDemoMode) {
    await loadDetail()
  }
}

function handleDelete() {
  if (!snap.value) return
  auth.requireAdmin(() => {
    store.deleteNode(snap.value!.agent.agent_id)
    void router.push('/overview')
  }, '移除节点需要管理员权限。')
}
</script>

<template>
  <div class="space-y-3 pb-4">
    <DemoBanner v-if="store.isDemoMode || store.errorState" />

    <!-- 单行紧凑详情头 -->
    <div class="rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 shadow-sm dark:border-slate-800 dark:bg-slate-900 flex flex-wrap items-center justify-between gap-2.5">
      <div class="flex flex-wrap items-center gap-2 min-w-0">
        <button
          @click="router.push('/overview')"
          class="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 cursor-pointer shrink-0"
        >
          <ArrowLeft class="h-3.5 w-3.5" /> 返回总览
        </button>

        <template v-if="snap">
          <span class="text-base shrink-0">{{ regionBadge.flag }}</span>
          <h1 class="text-base font-bold truncate">
            {{ snap.agent.labels?.display_name || snap.agent.hostname || snap.agent.agent_id.slice(0, 8) }}
          </h1>
          <span
            class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold shrink-0"
            :class="snap.health.status === 'critical'
              ? 'bg-rose-50 text-rose-700 dark:bg-rose-950 dark:text-rose-300'
              : snap.health.status === 'degraded'
                ? 'bg-amber-50 text-amber-700 dark:bg-amber-950 dark:text-amber-300'
                : 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300'"
          >
            {{ snap.health.status }}
          </span>
          <span
            v-if="detail?.view === 'public' && !hideGuestNoise"
            class="inline-flex items-center gap-1 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-600 dark:bg-slate-800 dark:text-slate-300"
          >
            <Lock class="h-2.5 w-2.5" /> 公开脱敏视图
          </span>
          <span class="text-xs font-mono text-slate-400 flex flex-wrap items-center gap-x-1.5">
            <span>{{ snap.host.os_name }} · {{ snap.agent.os }}/{{ snap.agent.arch }} · 运行 {{ formatDuration(snap.uptime.host_seconds) }}</span>
            <template v-if="detail?.agent_runtime.ip_address && !hideNodeIp">
              <span>·</span>
              <button
                v-if="!detail.agent_runtime.ip_masked"
                type="button"
                @click="copyDetailIp(detail.agent_runtime.ip_address)"
                class="text-brand-600 hover:underline dark:text-brand-400 cursor-pointer"
                :title="`点击复制公网/主 IP: ${detail.agent_runtime.ip_address}`"
              >
                {{ copiedIp ? '已复制 IP' : detail.agent_runtime.ip_address }}
              </button>
              <span v-else title="解锁管理员权限查看完整 IP">
                IP {{ detail.agent_runtime.ip_address }}{{ hideGuestNoise ? '' : '（已脱敏）' }}
              </span>
            </template>
            <span
              v-if="detail?.agent_runtime.host_ips && detail.agent_runtime.host_ips.length > 0"
              class="text-slate-500"
            >
              · 内网 {{ detail.agent_runtime.host_ips.join(', ') }}
            </span>
          </span>
        </template>
      </div>

      <div class="flex flex-wrap items-center gap-1.5 shrink-0">
        <!-- 管理员同屏选项卡（免往下拉） -->
        <div
          v-if="snap && !hideGuestNoise"
          class="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5 dark:border-slate-700 dark:bg-slate-800 text-xs mr-1"
        >
          <button
            @click="activeTab = 'charts'"
            class="rounded px-2.5 py-1 font-medium cursor-pointer transition-colors"
            :class="activeTab === 'charts' ? 'bg-brand-600 text-white' : 'text-slate-500'"
          >
            实时走势
          </button>
          <button
            @click="activeTab = 'infra'"
            class="rounded px-2.5 py-1 font-medium cursor-pointer transition-colors"
            :class="activeTab === 'infra' ? 'bg-brand-600 text-white' : 'text-slate-500'"
          >
            挂载与网卡
          </button>
          <button
            @click="activeTab = 'extra'"
            class="rounded px-2.5 py-1 font-medium cursor-pointer transition-colors"
            :class="activeTab === 'extra' ? 'bg-brand-600 text-white' : 'text-slate-500'"
          >
            延迟与进程
          </button>
        </div>

        <button
          @click="refresh()"
          class="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs dark:border-slate-700 dark:bg-slate-800 cursor-pointer"
        >
          <RefreshCw class="h-3.5 w-3.5" :class="{ 'animate-spin': isLoading }" /> 刷新
        </button>
        <button
          v-if="auth.isAdmin && snap"
          @click="openEditModal"
          class="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs dark:border-slate-700 dark:bg-slate-800 cursor-pointer"
          title="编辑节点"
        >
          <Edit2 class="h-3.5 w-3.5" />
        </button>
        <button
          v-if="auth.isAdmin && snap"
          @click="handleDelete"
          class="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-white px-2 py-1 text-xs text-rose-600 dark:border-rose-900 dark:bg-slate-800 cursor-pointer"
          title="移除节点"
        >
          <Trash2 class="h-3.5 w-3.5" />
        </button>
      </div>
    </div>

    <!-- 显式错误态（绝不回退展示假节点数据） -->
    <div
      v-if="errorState && !snap"
      class="rounded-xl border border-rose-200 bg-rose-50 p-5 text-xs text-rose-800 dark:border-rose-900 dark:bg-rose-950/50 dark:text-rose-200"
    >
      <div class="flex items-center gap-2 font-bold mb-1">
        <AlertCircle class="h-4 w-4" /> 无法加载节点详情（{{ errorState.code }}）
      </div>
      <p>{{ errorState.message }}</p>
      <div class="mt-3 flex gap-2">
        <button @click="refresh()" class="rounded-md bg-rose-600 px-3 py-1 font-semibold text-white cursor-pointer">重试</button>
        <button @click="router.push('/overview')" class="rounded-md border border-rose-300 px-3 py-1 cursor-pointer">返回总览</button>
      </div>
    </div>

    <template v-else-if="snap">
      <!-- 紧凑健康告警条 -->
      <div
        v-if="snap.health.checks.length > 0 && !hideGuestNoise"
        class="rounded-xl border border-amber-200 bg-amber-50/70 px-3.5 py-2 dark:border-amber-900 dark:bg-amber-950/40 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-900 dark:text-amber-200"
      >
        <span class="inline-flex items-center gap-1.5 font-bold"><ShieldCheck class="h-3.5 w-3.5" /> 活动告警 ({{ snap.health.checks.length }})</span>
        <span class="font-mono truncate">{{ snap.health.checks.map((c) => `[${c.id}] ${c.message}`).join(' · ') }}</span>
      </div>

      <!-- 4 格紧凑核心遥测摘要 -->
      <div class="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div class="rounded-xl border border-slate-200 bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900">
          <div class="flex items-center gap-1.5 text-xs text-slate-500"><Cpu class="h-3.5 w-3.5" /> CPU 使用率</div>
          <div class="mt-0.5 text-lg font-bold font-mono tabular-nums">{{ formatRatio(snap.cpu.total.usage_ratio) }}</div>
          <div class="text-[11px] text-slate-400 truncate">
            <template v-if="snap.cpu.physical_count && snap.cpu.physical_count !== snap.cpu.logical_count">
              {{ snap.cpu.physical_count }} 物理 / {{ snap.cpu.logical_count }} 逻辑核
            </template>
            <template v-else>{{ snap.cpu.logical_count }} 逻辑核</template>
            · iowait {{ formatRatio(snap.cpu.total.iowait_ratio) }}
          </div>
        </div>
        <div class="rounded-xl border border-slate-200 bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900">
          <div class="flex items-center gap-1.5 text-xs text-slate-500"><Database class="h-3.5 w-3.5" /> 物理内存</div>
          <div class="mt-0.5 text-lg font-bold font-mono tabular-nums">{{ formatRatio(snap.memory.usage_ratio) }}</div>
          <div class="text-[11px] font-mono text-slate-400 tabular-nums">{{ formatBytes(snap.memory.used_bytes) }} / {{ formatBytes(snap.memory.total_bytes) }}</div>
        </div>
        <div class="rounded-xl border border-slate-200 bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900">
          <div class="flex items-center gap-1.5 text-xs text-slate-500"><HardDrive class="h-3.5 w-3.5" /> 磁盘有效容量</div>
          <div class="mt-0.5 text-lg font-bold font-mono tabular-nums">
            {{ effectiveDiskSummary ? formatRatio(effectiveDiskSummary.usedBytes / effectiveDiskSummary.totalBytes) : '—' }}
          </div>
          <div class="text-[11px] font-mono text-slate-400 tabular-nums">
            {{ effectiveDiskSummary ? `${formatBytes(effectiveDiskSummary.usedBytes)} / ${formatBytes(effectiveDiskSummary.totalBytes)}` : '—' }}
          </div>
        </div>
        <div v-if="!hideGuestNoise" class="rounded-xl border border-slate-200 bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900">
          <div class="flex items-center gap-1.5 text-xs text-slate-500"><Activity class="h-3.5 w-3.5" /> 负载 · WAL</div>
          <div class="mt-0.5 text-lg font-bold font-mono tabular-nums">
            {{ snap.load.average_1m !== null ? snap.load.average_1m.toFixed(2) : (snap.load.processor_queue_length ?? '—') }}
            <span class="text-xs font-normal text-slate-400">({{ detail?.agent_runtime.wal_snapshots ?? 0 }} WAL)</span>
          </div>
          <div class="text-[11px] font-mono text-slate-400">
            {{ snap.load.average_1m !== null ? `5m ${snap.load.average_5m?.toFixed(2) ?? '—'} · Seq #${snap.sequence}` : `Seq #${snap.sequence}` }}
          </div>
        </div>
        <div v-else class="rounded-xl border border-slate-200 bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900">
          <div class="flex items-center gap-1.5 text-xs text-slate-500"><Gauge class="h-3.5 w-3.5" /> 系统负载</div>
          <div class="mt-0.5 text-lg font-bold font-mono tabular-nums">
            {{ snap.load.average_1m !== null ? snap.load.average_1m.toFixed(2) : (snap.load.processor_queue_length ?? '—') }}
          </div>
          <div class="text-[11px] font-mono text-slate-400">
            {{ snap.load.average_1m !== null ? `5m ${snap.load.average_5m?.toFixed(2) ?? '—'} · 15m ${snap.load.average_15m?.toFixed(2) ?? '—'}` : 'Windows 队列长度样本' }}
          </div>
        </div>
      </div>

      <!-- 选项卡 1：实时走势 + 紧凑配额条（访客默认单屏展示全部内容） -->
      <template v-if="activeTab === 'charts' || hideGuestNoise">
        <div
          v-if="snap.network.cycle_limit_bytes"
          class="rounded-xl border border-slate-200 bg-white px-4 py-3 dark:border-slate-800 dark:bg-slate-900"
        >
          <QuotaProgress
            :outbound-bytes="snap.network.cycle_outbound_bytes"
            :limit-bytes="snap.network.cycle_limit_bytes"
            :ratio="snap.network.cycle_outbound_ratio"
          />
        </div>

        <div class="grid grid-cols-1 lg:grid-cols-2 gap-3">
          <div class="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
            <h3 class="text-xs font-semibold text-slate-600 dark:text-slate-300 mb-2">CPU & 内存利用率趋势</h3>
            <LineChart :labels="chartLabels" :series="cpuMemSeries" :max-value="100" unit="%" />
          </div>
          <div class="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
            <h3 class="text-xs font-semibold text-slate-600 dark:text-slate-300 mb-2">物理网卡实时吞吐趋势</h3>
            <LineChart :labels="chartLabels" :series="netSeries" unit=" KB/s" />
          </div>
        </div>

        <LatencyMatrix
          v-if="snap.network.latency?.targets && snap.network.latency.targets.length > 0"
          :targets="snap.network.latency.targets"
        />
      </template>

      <!-- 选项卡 2（仅管理员）：文件系统与网络接口并排展示 -->
      <div v-else-if="activeTab === 'infra'" class="grid grid-cols-1 lg:grid-cols-2 gap-3">
        <div class="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
          <div class="flex flex-wrap items-center justify-between gap-2 mb-2.5">
            <div class="flex items-center gap-1.5">
              <HardDrive class="h-4 w-4 text-brand-600" />
              <h3 class="text-xs font-semibold">文件系统与挂载容量 ({{ snap.filesystems.items.length }})</h3>
            </div>
            <span v-if="effectiveDiskSummary" class="text-[11px] font-mono text-slate-500">
              有效合计：{{ formatBytes(effectiveDiskSummary.usedBytes) }} / {{ formatBytes(effectiveDiskSummary.totalBytes) }}
            </span>
          </div>
          <div class="overflow-x-auto max-h-72 overflow-y-auto">
            <table class="min-w-full text-xs">
              <thead class="text-slate-500 border-b border-slate-100 dark:border-slate-800">
                <tr>
                  <th class="py-1.5 text-left">挂载点</th>
                  <th class="py-1.5 text-left">类型</th>
                  <th class="py-1.5 text-right">已用 / 总量</th>
                  <th class="py-1.5 text-right">使用率</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100 dark:divide-slate-800">
                <tr v-for="fs in snap.filesystems.items" :key="fs.mountpoint">
                  <td class="py-1.5 font-mono">{{ fs.mountpoint }}</td>
                  <td class="py-1.5 text-slate-500">{{ fs.fstype }}</td>
                  <td class="py-1.5 text-right font-mono tabular-nums">{{ formatBytes(fs.used_bytes) }} / {{ formatBytes(fs.total_bytes) }}</td>
                  <td class="py-1.5 text-right font-mono font-semibold tabular-nums">{{ formatRatio(fs.usage_ratio) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        <div class="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
          <div class="flex items-center gap-1.5 mb-2.5">
            <Network class="h-4 w-4 text-brand-600" />
            <h3 class="text-xs font-semibold">网络接口明细 ({{ snap.network.interfaces.length }})</h3>
          </div>
          <div v-if="snap.network.interfaces.length > 0" class="overflow-x-auto max-h-72 overflow-y-auto">
            <table class="min-w-full text-xs">
              <thead class="text-slate-500 border-b border-slate-100 dark:border-slate-800">
                <tr>
                  <th class="py-1.5 text-left">接口</th>
                  <th class="py-1.5 text-left">类型</th>
                  <th class="py-1.5 text-right">Rx / Tx</th>
                  <th class="py-1.5 text-right">丢 / 错</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100 dark:divide-slate-800">
                <tr v-for="iface in snap.network.interfaces" :key="iface.name">
                  <td class="py-1.5 font-mono font-semibold">{{ iface.name }}</td>
                  <td class="py-1.5 text-slate-500">{{ iface.class }}</td>
                  <td class="py-1.5 text-right font-mono tabular-nums">
                    {{ formatSpeed(iface.receive_bytes_per_second) }} / {{ formatSpeed(iface.transmit_bytes_per_second) }}
                  </td>
                  <td class="py-1.5 text-right font-mono tabular-nums">
                    {{ iface.receive_dropped_total + iface.transmit_dropped_total }} /
                    {{ iface.receive_errors_total + iface.transmit_errors_total }}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <p v-else class="text-xs text-slate-400 py-4">当前视图无细粒度网卡列表。</p>
        </div>
      </div>

      <!-- 选项卡 3（仅管理员）：延迟矩阵与 Top 进程 -->
      <div v-else class="space-y-3">
        <LatencyMatrix :targets="snap.network.latency?.targets ?? null" />

        <div
          v-if="snap.processes.top.length > 0"
          class="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900"
        >
          <h3 class="text-xs font-semibold mb-2">进程资源占用 Top-{{ snap.processes.top.length }} (总计 {{ snap.processes.count }})</h3>
          <div class="overflow-x-auto max-h-64 overflow-y-auto">
            <table class="min-w-full text-xs">
              <thead class="text-slate-500 border-b border-slate-100 dark:border-slate-800">
                <tr>
                  <th class="py-1.5 text-left">PID</th>
                  <th class="py-1.5 text-left">名称</th>
                  <th class="py-1.5 text-left">状态</th>
                  <th class="py-1.5 text-right">RSS 内存</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100 dark:divide-slate-800">
                <tr v-for="p in snap.processes.top" :key="p.pid">
                  <td class="py-1.5 font-mono text-slate-400">{{ p.pid }}</td>
                  <td class="py-1.5 font-medium">{{ p.name }}</td>
                  <td class="py-1.5 text-slate-500">{{ p.state }}</td>
                  <td class="py-1.5 text-right font-mono tabular-nums">{{ formatBytes(p.rss_bytes) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </template>

    <ServerModal
      v-if="auth.isAdmin"
      :is-open="isEditModalOpen"
      mode="edit"
      :initial-data="editingNode"
      @close="isEditModalOpen = false"
      @save="handleSaveEdit"
    />
  </div>
</template>
