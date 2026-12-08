<script setup lang="ts">
import { ArrowDownLeft, ArrowUpRight, CheckCircle2, Edit2, FlaskConical, Trash2, WifiOff } from 'lucide-vue-next'
import type { NodeOverviewItem } from '../types/contract'
import { formatRatio, formatSpeed, getRegionBadge } from '../utils/format'
import QuotaProgress from './QuotaProgress.vue'

defineProps<{
  node: NodeOverviewItem
  isDemo?: boolean
}>()

const emit = defineEmits<{
  (e: 'select', agentId: string): void
  (e: 'edit', node: NodeOverviewItem, ev: Event): void
  (e: 'delete', node: NodeOverviewItem, ev: Event): void
}>()

function statusBadge(node: NodeOverviewItem) {
  if (!node.is_online) {
    return { cls: 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400', label: '离线' }
  }
  if (node.health_status === 'critical') {
    return { cls: 'bg-rose-50 text-rose-700 dark:bg-rose-950 dark:text-rose-300', label: '严重告警' }
  }
  if (node.health_status === 'degraded') {
    return { cls: 'bg-amber-50 text-amber-700 dark:bg-amber-950 dark:text-amber-300', label: '健康降级' }
  }
  return { cls: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300', label: '运行正常' }
}
</script>

<template>
  <article
    @click="emit('select', node.agent_id)"
    class="group relative flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-5 shadow-sm transition-all hover:-translate-y-0.5 hover:border-brand-300 hover:shadow-md dark:border-slate-800 dark:bg-slate-900 dark:hover:border-brand-700 cursor-pointer"
  >
    <div>
      <div class="flex items-start justify-between gap-2 mb-3">
        <div class="min-w-0">
          <div class="flex items-center gap-1.5">
            <span class="text-base" :title="getRegionBadge(node.labels).name">{{ getRegionBadge(node.labels).flag }}</span>
            <h3 class="font-bold text-sm text-slate-900 dark:text-slate-100 truncate">
              {{ node.display_name || node.hostname }}
            </h3>
            <span
              v-if="isDemo"
              class="inline-flex items-center gap-0.5 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800 dark:bg-amber-950 dark:text-amber-300"
            >
              <FlaskConical class="h-2.5 w-2.5" /> 演示
            </span>
          </div>
          <p class="mt-0.5 text-[11px] font-mono text-slate-400 truncate">
            {{ node.os }}/{{ node.arch }} · {{ node.agent_id.slice(0, 8) }}
          </p>
        </div>

        <div class="flex items-center gap-1 shrink-0">
          <span
            class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold"
            :class="statusBadge(node).cls"
          >
            <CheckCircle2 v-if="node.is_online && node.health_status === 'ok'" class="h-3 w-3" />
            <WifiOff v-else-if="!node.is_online" class="h-3 w-3" />
            {{ statusBadge(node).label }}
          </span>
        </div>
      </div>

      <div class="space-y-2.5 text-xs">
        <div>
          <div class="flex justify-between mb-1">
            <span class="text-slate-500">CPU</span>
            <span class="font-mono font-semibold">{{ formatRatio(node.cpu_usage_ratio) }}</span>
          </div>
          <div class="h-1.5 w-full rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
            <div
              class="h-full rounded-full bg-brand-600 transition-all"
              :style="{ width: `${Math.min((node.cpu_usage_ratio ?? 0) * 100, 100)}%` }"
            ></div>
          </div>
        </div>

        <div>
          <div class="flex justify-between mb-1">
            <span class="text-slate-500">内存</span>
            <span class="font-mono font-semibold">{{ formatRatio(node.memory_usage_ratio) }}</span>
          </div>
          <div class="h-1.5 w-full rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
            <div
              class="h-full rounded-full bg-violet-500 transition-all"
              :style="{ width: `${Math.min((node.memory_usage_ratio ?? 0) * 100, 100)}%` }"
            ></div>
          </div>
        </div>

        <div>
          <div class="flex justify-between mb-1">
            <span class="text-slate-500">磁盘峰值</span>
            <span class="font-mono font-semibold">{{ formatRatio(node.disk_usage_ratio) }}</span>
          </div>
          <div class="h-1.5 w-full rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
            <div
              class="h-full rounded-full bg-amber-500 transition-all"
              :style="{ width: `${Math.min((node.disk_usage_ratio ?? 0) * 100, 100)}%` }"
            ></div>
          </div>
        </div>

        <QuotaProgress
          v-if="node.cycle_limit_bytes"
          :outbound-bytes="node.cycle_outbound_bytes"
          :limit-bytes="node.cycle_limit_bytes"
          :ratio="node.cycle_outbound_ratio"
          compact
        />
      </div>
    </div>

    <div class="mt-4 pt-3 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between text-[11px]">
      <div class="flex items-center gap-3 font-mono text-slate-600 dark:text-slate-300">
        <span class="inline-flex items-center gap-0.5 text-sky-600 dark:text-sky-400">
          <ArrowDownLeft class="h-3 w-3" /> {{ formatSpeed(node.network_rx_bytes_per_sec) }}
        </span>
        <span class="inline-flex items-center gap-0.5 text-emerald-600 dark:text-emerald-400">
          <ArrowUpRight class="h-3 w-3" /> {{ formatSpeed(node.network_tx_bytes_per_sec) }}
        </span>
      </div>

      <div class="flex items-center gap-1 opacity-75 group-hover:opacity-100">
        <button
          type="button"
          @click="emit('edit', node, $event)"
          class="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800"
          title="编辑节点"
        >
          <Edit2 class="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          @click="emit('delete', node, $event)"
          class="rounded p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-950"
          title="移除节点"
        >
          <Trash2 class="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  </article>
</template>
