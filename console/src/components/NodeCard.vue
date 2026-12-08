<script setup lang="ts">
import { ref } from 'vue'
import { Edit2, FlaskConical, Trash2 } from 'lucide-vue-next'
import type { NodeOverviewItem } from '../types/contract'
import { formatBytes, formatRatio, formatSpeed, getRegionBadge } from '../utils/format'

defineProps<{
  node: NodeOverviewItem
  isDemo?: boolean
  isAdmin?: boolean
  hideIp?: boolean
}>()

const emit = defineEmits<{
  (e: 'select', agentId: string): void
  (e: 'edit', node: NodeOverviewItem, ev: Event): void
  (e: 'delete', node: NodeOverviewItem, ev: Event): void
}>()

const copied = ref(false)
function copyIp(ip: string, ev: Event) {
  ev.stopPropagation()
  void navigator.clipboard?.writeText(ip)
  copied.value = true
  setTimeout(() => {
    copied.value = false
  }, 1500)
}

function statusBadge(node: NodeOverviewItem) {
  if (!node.is_online) {
    return { cls: 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400', dot: 'bg-slate-400', label: '离线' }
  }
  if (node.health_status === 'critical') {
    return { cls: 'bg-rose-50 text-rose-700 dark:bg-rose-950 dark:text-rose-300', dot: 'bg-rose-500', label: '告警' }
  }
  if (node.health_status === 'degraded') {
    return { cls: 'bg-amber-50 text-amber-700 dark:bg-amber-950 dark:text-amber-300', dot: 'bg-amber-500', label: '降级' }
  }
  return { cls: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300', dot: 'bg-emerald-500', label: '在线' }
}

function quotaText(node: NodeOverviewItem): string | null {
  if (!node.cycle_limit_bytes || node.cycle_limit_bytes <= 0) return null
  const ratio = node.cycle_outbound_ratio ?? (node.cycle_outbound_bytes ?? 0) / node.cycle_limit_bytes
  return `流量 ${(Math.min(Math.max(ratio, 0), 1) * 100).toFixed(0)}%`
}
</script>

<template>
  <article
    @click="emit('select', node.agent_id)"
    class="group relative flex flex-col justify-between gap-2.5 rounded-xl border border-slate-200 bg-white p-3.5 shadow-sm transition-all hover:border-brand-400 hover:shadow dark:border-slate-800 dark:bg-slate-900 dark:hover:border-brand-700 cursor-pointer"
  >
    <div class="flex items-center justify-between gap-2">
      <div class="min-w-0">
        <div class="flex items-center gap-1.5 min-w-0">
          <span class="text-sm shrink-0" :title="getRegionBadge(node.labels).name">{{ getRegionBadge(node.labels).flag }}</span>
          <h3 class="font-bold text-sm text-slate-900 dark:text-slate-100 truncate">
            {{ node.display_name || node.hostname }}
          </h3>
          <span
            v-if="isDemo"
            class="inline-flex items-center gap-0.5 rounded bg-amber-100 px-1 py-0.5 text-[10px] font-semibold text-amber-800 dark:bg-amber-950 dark:text-amber-300 shrink-0"
          >
            <FlaskConical class="h-2.5 w-2.5" /> 演示
          </span>
        </div>
        <p class="text-[11px] font-mono text-slate-400 truncate flex items-center gap-1">
          <span>{{ node.os }}/{{ node.arch }}</span>
          <template v-if="node.ip_address && !hideIp">
            <span>·</span>
            <button
              v-if="!node.ip_masked"
              type="button"
              @click="copyIp(node.ip_address, $event)"
              class="truncate text-brand-600 hover:underline dark:text-brand-400 cursor-pointer"
              :title="`点击复制 ${node.ip_address}`"
            >
              {{ copied ? '已复制' : node.ip_address }}
            </button>
            <span v-else class="truncate" title="解锁管理员权限查看完整 IP">{{ node.ip_address }}</span>
          </template>
          <span v-else-if="!hideIp">· {{ node.agent_id.slice(0, 8) }}</span>
        </p>
      </div>

      <span
        class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold shrink-0"
        :class="statusBadge(node).cls"
      >
        <span class="w-1.5 h-1.5 rounded-full" :class="statusBadge(node).dot"></span>
        {{ statusBadge(node).label }}
      </span>
    </div>

    <div class="space-y-1.5 text-xs">
      <div class="flex items-center gap-2">
        <span class="w-14 text-slate-500 shrink-0">CPU {{ node.cpu_logical_count ? `${node.cpu_logical_count}C` : '' }}</span>
        <div class="flex-1 h-1.5 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
          <div class="h-full rounded-full bg-brand-600 transition-all" :style="{ width: `${Math.min((node.cpu_usage_ratio ?? 0) * 100, 100)}%` }"></div>
        </div>
        <span class="w-12 text-right font-mono font-semibold tabular-nums whitespace-nowrap">{{ formatRatio(node.cpu_usage_ratio) }}</span>
      </div>

      <div class="flex items-center gap-2">
        <span class="w-14 text-slate-500 shrink-0">内存</span>
        <div class="flex-1 h-1.5 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
          <div class="h-full rounded-full bg-violet-500 transition-all" :style="{ width: `${Math.min((node.memory_usage_ratio ?? 0) * 100, 100)}%` }"></div>
        </div>
        <span class="text-right font-mono tabular-nums whitespace-nowrap text-[11px]">
          <strong class="font-semibold text-slate-800 dark:text-slate-200">{{ formatRatio(node.memory_usage_ratio) }}</strong>
          <span v-if="node.memory_total_bytes" class="text-slate-400"> · {{ formatBytes(node.memory_used_bytes) }}/{{ formatBytes(node.memory_total_bytes) }}</span>
        </span>
      </div>

      <div class="flex items-center gap-2">
        <span class="w-14 text-slate-500 shrink-0">磁盘</span>
        <div class="flex-1 h-1.5 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
          <div class="h-full rounded-full bg-amber-500 transition-all" :style="{ width: `${Math.min((node.disk_usage_ratio ?? 0) * 100, 100)}%` }"></div>
        </div>
        <span class="text-right font-mono tabular-nums whitespace-nowrap text-[11px]">
          <strong class="font-semibold text-slate-800 dark:text-slate-200">{{ formatRatio(node.disk_usage_ratio) }}</strong>
          <span v-if="node.disk_total_bytes" class="text-slate-400"> · {{ formatBytes(node.disk_used_bytes) }}/{{ formatBytes(node.disk_total_bytes) }}</span>
        </span>
      </div>
    </div>

    <div class="pt-2 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums">
      <div class="flex items-center gap-2.5 truncate">
        <span class="text-sky-600 dark:text-sky-400">↓ {{ formatSpeed(node.network_rx_bytes_per_sec) }}</span>
        <span class="text-emerald-600 dark:text-emerald-400">↑ {{ formatSpeed(node.network_tx_bytes_per_sec) }}</span>
      </div>

      <div class="flex items-center gap-1.5 shrink-0">
        <span v-if="quotaText(node)" class="text-slate-400">{{ quotaText(node) }}</span>
        <template v-if="isAdmin">
          <button
            type="button"
            @click="emit('edit', node, $event)"
            class="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 cursor-pointer"
            title="编辑节点"
          >
            <Edit2 class="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            @click="emit('delete', node, $event)"
            class="rounded p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-950 cursor-pointer"
            title="移除节点"
          >
            <Trash2 class="h-3.5 w-3.5" />
          </button>
        </template>
      </div>
    </div>
  </article>
</template>
