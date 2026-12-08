<script setup lang="ts">
import { ref, computed, defineAsyncComponent, watch } from 'vue'
import { useRouter } from 'vue-router'
import {
  FlaskConical,
  LayoutGrid,
  List,
  Plus,
  RefreshCw,
  Search,
  Server,
} from 'lucide-vue-next'
import type { NodeOverviewItem } from '../types/contract'
import { useAuthStore } from '../stores/auth'
import { useNodesStore, type NodeFormData } from '../stores/nodes'
import { useSettingsStore } from '../stores/settings'
import { usePolling } from '../composables/usePolling'
import { formatBytes, formatSpeed } from '../utils/format'
import NodeCard from '../components/NodeCard.vue'

const DemoBanner = defineAsyncComponent(() => import('../components/DemoBanner.vue'))
const NodeTable = defineAsyncComponent(() => import('../components/NodeTable.vue'))
const ServerModal = defineAsyncComponent(() => import('../components/ServerModal.vue'))

const router = useRouter()
const auth = useAuthStore()
const store = useNodesStore()
const settingsStore = useSettingsStore()

const hideNodeIp = computed(() => !auth.isAdmin && Boolean(settingsStore.settings.guestPolicy?.hideNodeIp))
const visibleBaseNodes = computed(() => {
  if (!auth.isAdmin && settingsStore.settings.guestPolicy?.hideOfflineNodes) {
    return store.nodes.filter((n) => n.is_online)
  }
  return store.nodes
})

const searchQuery = ref('')
const selectedOs = ref('all')
const selectedStatus = ref('all')

const isModalOpen = ref(false)
const modalMode = ref<'add' | 'edit'>('add')
const editingNode = ref<Partial<NodeFormData> | undefined>(undefined)
const nodeToDelete = ref<{ id: string; name: string } | null>(null)

const { refresh } = usePolling((signal) => store.refreshOverview(signal), 10_000)

watch(
  () => auth.isAdmin,
  () => {
    if (!store.isDemoMode) {
      void store.refreshOverview()
    }
  }
)

const osList = computed(() => Array.from(new Set(visibleBaseNodes.value.map((n) => n.os))).sort())

const filteredNodes = computed(() => {
  const q = searchQuery.value.trim().toLowerCase()
  return visibleBaseNodes.value.filter((n) => {
    if (selectedOs.value !== 'all' && n.os !== selectedOs.value) return false
    if (selectedStatus.value === 'online' && !n.is_online) return false
    if (selectedStatus.value === 'offline' && n.is_online) return false
    if (selectedStatus.value === 'degraded' && n.health_status !== 'degraded' && n.health_status !== 'critical') {
      return false
    }
    if (!q) return true
    const labelsText = Object.values(n.labels || {}).join(' ').toLowerCase()
    return (
      (n.display_name || '').toLowerCase().includes(q) ||
      (n.hostname || '').toLowerCase().includes(q) ||
      (!hideNodeIp.value && (n.ip_address || '').toLowerCase().includes(q)) ||
      (auth.isAdmin && n.agent_id.toLowerCase().includes(q)) ||
      labelsText.includes(q)
    )
  })
})

const metricsSummary = computed(() => {
  const list = visibleBaseNodes.value
  return {
    total: list.length,
    online: list.filter((n) => n.is_online).length,
    degraded: list.filter((n) => n.health_status === 'degraded' || n.health_status === 'critical').length,
    offline: list.filter((n) => !n.is_online).length,
    cores: list.reduce((acc, n) => acc + (n.cpu_logical_count || 0), 0),
    memBytes: list.reduce((acc, n) => acc + (n.memory_total_bytes || 0), 0),
    diskBytes: list.reduce((acc, n) => acc + (n.disk_total_bytes || 0), 0),
    rxBps: list.reduce((acc, n) => acc + (n.is_online ? n.network_rx_bytes_per_sec || 0 : 0), 0),
  }
})

function openAddModal() {
  auth.requireAdmin(() => {
    modalMode.value = 'add'
    editingNode.value = undefined
    isModalOpen.value = true
  }, '添加服务器需要管理员权限。请输入管理口令解锁。')
}

function openEditModal(node: NodeOverviewItem, e: Event) {
  e.stopPropagation()
  auth.requireAdmin(() => {
    modalMode.value = 'edit'
    editingNode.value = {
      agent_id: node.agent_id,
      hostname: node.hostname,
      display_name: node.display_name || node.hostname,
      os: (node.os as 'linux' | 'windows' | 'darwin') || 'linux',
      arch: node.arch || 'x86_64',
      region: node.labels?.region || 'US-West',
      group: node.labels?.group || '默认分组',
      cycle_start_day: 1,
      monthly_limit_gib: node.cycle_limit_bytes ? Math.round(node.cycle_limit_bytes / (1024 ** 3)) : 1024,
    }
    isModalOpen.value = true
  }, '修改节点配置需要管理员权限。')
}

function requestDeleteNode(node: NodeOverviewItem, e: Event) {
  e.stopPropagation()
  auth.requireAdmin(() => {
    nodeToDelete.value = { id: node.agent_id, name: node.display_name || node.hostname }
  }, '移除节点需要管理员权限。')
}

async function handleSaveNode(data: NodeFormData) {
  if (modalMode.value === 'add') {
    store.createLocalDemoNode(data)
  } else if (data.agent_id) {
    await store.updateNode(data.agent_id, data)
  }
}

function confirmDeleteNode() {
  if (!nodeToDelete.value) return
  store.deleteNode(nodeToDelete.value.id)
  nodeToDelete.value = null
}
</script>

<template>
  <div class="space-y-3">
    <DemoBanner v-if="store.isDemoMode || store.errorState" />

    <!-- 单行紧凑态势汇总 + 筛选与操作工具条（确保一屏直达节点网格） -->
    <section class="rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 shadow-sm dark:border-slate-800 dark:bg-slate-900 flex flex-wrap items-center justify-between gap-2.5 text-xs">
      <div class="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono tabular-nums">
        <span class="inline-flex items-center gap-1.5 font-sans text-sm font-bold tracking-tight text-slate-900 dark:text-slate-100">
          <span
            class="h-2 w-2 rounded-full"
            :class="store.isLive && !store.isDemoMode ? 'bg-emerald-500 animate-pulse' : 'bg-slate-400'"
          ></span>
          集群态势
        </span>
        <span class="text-slate-500">
          在线 <strong class="text-emerald-600 dark:text-emerald-400">{{ metricsSummary.online }}</strong>/{{ metricsSummary.total }}
        </span>
        <span v-if="metricsSummary.degraded > 0" class="text-slate-500">
          告警 <strong class="text-amber-600 dark:text-amber-400">{{ metricsSummary.degraded }}</strong>
        </span>
        <span v-if="metricsSummary.offline > 0" class="text-slate-500">
          离线 <strong class="text-slate-600 dark:text-slate-300">{{ metricsSummary.offline }}</strong>
        </span>
        <span v-if="metricsSummary.cores > 0" class="hidden sm:inline text-slate-500">
          算力 <strong class="text-slate-800 dark:text-slate-200">{{ metricsSummary.cores }}核 · {{ formatBytes(metricsSummary.memBytes) }} · {{ formatBytes(metricsSummary.diskBytes) }}</strong>
        </span>
        <span v-if="metricsSummary.rxBps > 0" class="hidden lg:inline text-slate-500">
          下行 <strong class="text-sky-600 dark:text-sky-400">{{ formatSpeed(metricsSummary.rxBps) }}</strong>
        </span>
      </div>

      <div class="flex flex-wrap items-center gap-1.5">
        <div class="relative">
          <Search class="absolute left-2.5 top-1.5 h-3.5 w-3.5 text-slate-400" />
          <input
            v-model="searchQuery"
            type="text"
            :placeholder="auth.isAdmin ? '检索主机/IP/标签...' : '筛选节点/区域...'"
            class="w-36 sm:w-44 rounded-lg border border-slate-200 bg-slate-50 pl-7 pr-2.5 py-1 text-xs focus:border-brand-500 focus:bg-white focus:outline-none dark:border-slate-700 dark:bg-slate-800"
          />
        </div>

        <select
          v-if="osList.length > 1"
          v-model="selectedOs"
          class="rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 text-xs dark:border-slate-700 dark:bg-slate-800"
        >
          <option value="all">全部平台</option>
          <option v-for="os in osList" :key="os" :value="os">{{ os }}</option>
        </select>

        <select
          v-model="selectedStatus"
          class="rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 text-xs dark:border-slate-700 dark:bg-slate-800"
        >
          <option value="all">全部状态</option>
          <option value="online">在线</option>
          <option value="offline">离线</option>
          <option value="degraded">告警</option>
        </select>

        <div class="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5 dark:border-slate-700 dark:bg-slate-800">
          <button
            @click="store.setViewMode('cards')"
            class="inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs font-medium transition-colors cursor-pointer"
            :class="store.viewMode === 'cards' ? 'bg-brand-600 text-white' : 'text-slate-500'"
          >
            <LayoutGrid class="h-3 w-3" /> 卡片
          </button>
          <button
            @click="store.setViewMode('table')"
            class="inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs font-medium transition-colors cursor-pointer"
            :class="store.viewMode === 'table' ? 'bg-brand-600 text-white' : 'text-slate-500'"
          >
            <List class="h-3 w-3" /> 表格
          </button>
        </div>

        <button
          @click="refresh()"
          class="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 cursor-pointer"
          title="立即刷新"
        >
          <RefreshCw class="h-3 w-3" :class="{ 'animate-spin': store.isLoading }" />
          <span class="hidden sm:inline">刷新</span>
        </button>

        <button
          v-if="auth.isAdmin"
          @click="openAddModal"
          class="inline-flex items-center gap-1 rounded-lg bg-brand-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-brand-700 cursor-pointer"
        >
          <Plus class="h-3.5 w-3.5" /> 接入
        </button>
      </div>
    </section>

    <!-- 节点列表 / 空态引导（绝不静默伪造 mock 节点） -->
    <div v-if="filteredNodes.length > 0">
      <div v-if="store.viewMode === 'cards'" class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
        <NodeCard
          v-for="node in filteredNodes"
          :key="node.agent_id"
          :node="node"
          :is-demo="store.isDemoMode"
          :is-admin="auth.isAdmin"
          :hide-ip="hideNodeIp"
          @select="(id) => router.push(`/nodes/${id}`)"
          @edit="openEditModal"
          @delete="requestDeleteNode"
        />
      </div>
      <NodeTable
        v-else
        :nodes="filteredNodes"
        :is-demo="store.isDemoMode"
        :is-admin="auth.isAdmin"
        :hide-ip="hideNodeIp"
        @select="(id) => router.push(`/nodes/${id}`)"
        @edit="openEditModal"
        @delete="requestDeleteNode"
      />
    </div>

    <div
      v-else
      class="rounded-xl border border-dashed border-slate-300 bg-white p-10 text-center dark:border-slate-700 dark:bg-slate-900"
    >
      <Server class="mx-auto h-10 w-10 text-slate-300 dark:text-slate-600 mb-3" />
      <h3 class="text-sm font-semibold text-slate-800 dark:text-slate-200">
        {{ visibleBaseNodes.length === 0 ? (auth.isAdmin ? '暂无真实探针节点上报' : '暂无在线监控节点') : '没有符合筛选条件的节点' }}
      </h3>
      <template v-if="auth.isAdmin">
        <p class="mt-1 text-xs text-slate-500">
          请部署 Sprobe Agent 指向当前站点 <code class="font-mono">/api/v1/ingest</code>，或显式切换演示数据集体验控制台界面。
        </p>
        <div class="mt-4 flex justify-center gap-3">
          <button
            @click="openAddModal"
            class="rounded-lg bg-brand-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-brand-700 cursor-pointer"
          >
            查看安装指令
          </button>
          <button
            v-if="!store.isDemoMode"
            @click="store.enableDemoMode()"
            class="inline-flex items-center gap-1.5 rounded-lg border border-amber-300 bg-amber-50 px-3.5 py-1.5 text-xs font-semibold text-amber-800 hover:bg-amber-100 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-200 cursor-pointer"
          >
            <FlaskConical class="h-3.5 w-3.5" /> 加载演示数据体验
          </button>
        </div>
      </template>
      <p v-else class="mt-1 text-xs text-slate-500">
        {{ visibleBaseNodes.length === 0 ? '当前暂无公开可见的监控节点数据，请稍后刷新查看。' : '请尝试调整筛选条件或清空关键词。' }}
      </p>
    </div>

    <ServerModal
      v-if="auth.isAdmin && isModalOpen"
      :is-open="isModalOpen"
      :mode="modalMode"
      :initial-data="editingNode"
      @close="isModalOpen = false"
      @save="handleSaveNode"
    />

    <div v-if="nodeToDelete" class="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4">
      <div class="w-full max-w-sm rounded-xl bg-white p-5 shadow-xl dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
        <h3 class="text-sm font-bold">确认移除节点？</h3>
        <p class="mt-2 text-xs text-slate-500">
          确定将 <strong class="text-slate-800 dark:text-slate-200">{{ nodeToDelete.name }}</strong> 从当前控制台视图中移除吗？
        </p>
        <div class="mt-4 flex justify-end gap-2">
          <button @click="nodeToDelete = null" class="rounded-lg border px-3 py-1.5 text-xs dark:border-slate-700">取消</button>
          <button @click="confirmDeleteNode" class="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-700">确认移除</button>
        </div>
      </div>
    </div>
  </div>
</template>
