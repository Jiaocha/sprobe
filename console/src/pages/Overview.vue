<script setup lang="ts">
import { ref, computed, defineAsyncComponent, watch } from 'vue'
import { useRouter } from 'vue-router'
import {
  Activity,
  AlertTriangle,
  FlaskConical,
  LayoutGrid,
  List,
  Plus,
  Radio,
  RefreshCw,
  Search,
  Server,
  WifiOff,
} from 'lucide-vue-next'
import type { NodeOverviewItem } from '../types/contract'
import { useAuthStore } from '../stores/auth'
import { useNodesStore, type NodeFormData } from '../stores/nodes'
import { useSettingsStore } from '../stores/settings'
import { usePolling } from '../composables/usePolling'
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
  <div class="space-y-6">
    <DemoBanner v-if="store.isDemoMode || store.errorState" />

    <div class="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
      <div>
        <div class="flex items-center gap-2.5">
          <h1 class="text-xl font-bold tracking-tight">集群状态总览</h1>
          <span
            v-if="store.isLive && !store.isDemoMode"
            class="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400"
          >
            <Radio class="h-3 w-3 animate-pulse" /> 实时采集
          </span>
        </div>
        <p class="mt-1 text-xs text-slate-500">
          轻量高性能跨平台探针集群 • 10s 自动刷新（后台自动暂停）
        </p>
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <div class="inline-flex rounded-lg border border-slate-200 bg-white p-0.5 dark:border-slate-800 dark:bg-slate-900">
          <button
            @click="store.setViewMode('cards')"
            class="inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer"
            :class="store.viewMode === 'cards' ? 'bg-brand-50 text-brand-700 dark:bg-brand-950 dark:text-brand-300' : 'text-slate-500'"
          >
            <LayoutGrid class="h-3.5 w-3.5" /> 卡片
          </button>
          <button
            @click="store.setViewMode('table')"
            class="inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer"
            :class="store.viewMode === 'table' ? 'bg-brand-50 text-brand-700 dark:bg-brand-950 dark:text-brand-300' : 'text-slate-500'"
          >
            <List class="h-3.5 w-3.5" /> 表格
          </button>
        </div>

        <button
          @click="refresh()"
          class="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 cursor-pointer"
        >
          <RefreshCw class="h-3.5 w-3.5" :class="{ 'animate-spin': store.isLoading }" /> 刷新
        </button>

        <button
          v-if="auth.isAdmin"
          @click="openAddModal"
          class="inline-flex items-center gap-1.5 rounded-lg bg-brand-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-brand-700 cursor-pointer"
        >
          <Plus class="h-3.5 w-3.5" /> 接入节点
        </button>
      </div>
    </div>

    <!-- KPI 汇总卡 -->
    <div class="grid grid-cols-2 lg:grid-cols-4 gap-4">
      <div class="rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-slate-900 flex items-center justify-between">
        <div>
          <p class="text-xs text-slate-500">节点总数</p>
          <p class="mt-1 text-2xl font-bold font-mono">{{ metricsSummary.total }}</p>
        </div>
        <Server class="h-7 w-7 text-slate-300 dark:text-slate-700" />
      </div>
      <div class="rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-slate-900 flex items-center justify-between">
        <div>
          <p class="text-xs text-slate-500">在线运行</p>
          <p class="mt-1 text-2xl font-bold font-mono text-emerald-600">{{ metricsSummary.online }}</p>
        </div>
        <Activity class="h-7 w-7 text-emerald-200 dark:text-emerald-900" />
      </div>
      <div class="rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-slate-900 flex items-center justify-between">
        <div>
          <p class="text-xs text-slate-500">健康告警</p>
          <p class="mt-1 text-2xl font-bold font-mono text-amber-600">{{ metricsSummary.degraded }}</p>
        </div>
        <AlertTriangle class="h-7 w-7 text-amber-200 dark:text-amber-900" />
      </div>
      <div class="rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-slate-900 flex items-center justify-between">
        <div>
          <p class="text-xs text-slate-500">失联离线</p>
          <p class="mt-1 text-2xl font-bold font-mono text-slate-500">{{ metricsSummary.offline }}</p>
        </div>
        <WifiOff class="h-7 w-7 text-slate-200 dark:text-slate-800" />
      </div>
    </div>

    <!-- 搜索筛选栏 -->
    <div class="flex flex-col sm:flex-row gap-3">
      <div class="relative flex-1">
        <Search class="absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
        <input
          v-model="searchQuery"
          type="text"
          :placeholder="auth.isAdmin ? '检索主机名、ID、IP、区域或分组标签...' : '检索节点名称、区域或标签...'"
          class="w-full rounded-lg border border-slate-200 bg-white pl-9 pr-3 py-2 text-xs focus:border-brand-500 focus:outline-none dark:border-slate-800 dark:bg-slate-900"
        />
      </div>
      <select
        v-model="selectedOs"
        class="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-800 dark:bg-slate-900"
      >
        <option value="all">全部平台</option>
        <option v-for="os in osList" :key="os" :value="os">{{ os }}</option>
      </select>
      <select
        v-model="selectedStatus"
        class="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-800 dark:bg-slate-900"
      >
        <option value="all">全部状态</option>
        <option value="online">在线</option>
        <option value="offline">离线</option>
        <option value="degraded">告警/降级</option>
      </select>
    </div>

    <!-- 节点列表 / 空态引导（绝不静默伪造 mock 节点） -->
    <div v-if="filteredNodes.length > 0">
      <div v-if="store.viewMode === 'cards'" class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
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
