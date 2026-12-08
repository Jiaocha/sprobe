<script setup lang="ts">
import { Edit2, Trash2 } from 'lucide-vue-next'
import type { NodeOverviewItem } from '../types/contract'
import { formatBytes, formatRatio, formatSpeed, getRegionBadge } from '../utils/format'

defineProps<{
  nodes: NodeOverviewItem[]
  isDemo?: boolean
  isAdmin?: boolean
  hideIp?: boolean
}>()

const emit = defineEmits<{
  (e: 'select', agentId: string): void
  (e: 'edit', node: NodeOverviewItem, ev: Event): void
  (e: 'delete', node: NodeOverviewItem, ev: Event): void
}>()
</script>

<template>
  <div class="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm dark:border-slate-800 dark:bg-slate-900">
    <div class="overflow-x-auto">
      <table class="min-w-full divide-y divide-slate-200 dark:divide-slate-800 text-xs">
        <thead class="bg-slate-50 dark:bg-slate-800/60 text-slate-500">
          <tr>
            <th class="px-4 py-3 text-left font-semibold">节点</th>
            <th class="px-4 py-3 text-left font-semibold">状态</th>
            <th class="px-4 py-3 text-right font-semibold">CPU</th>
            <th class="px-4 py-3 text-right font-semibold">内存</th>
            <th class="px-4 py-3 text-right font-semibold">磁盘</th>
            <th class="px-4 py-3 text-right font-semibold">负载 1m</th>
            <th class="px-4 py-3 text-right font-semibold">下行 / 上行</th>
            <th v-if="isAdmin" class="px-4 py-3 text-right font-semibold">操作</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-slate-100 dark:divide-slate-800">
          <tr
            v-for="n in nodes"
            :key="n.agent_id"
            @click="emit('select', n.agent_id)"
            class="hover:bg-slate-50/80 dark:hover:bg-slate-800/40 cursor-pointer transition-colors"
          >
            <td class="px-4 py-3 font-medium">
              <div class="flex items-center gap-2">
                <span>{{ getRegionBadge(n.labels).flag }}</span>
                <div>
                  <div class="font-semibold text-slate-900 dark:text-slate-100">
                    {{ n.display_name || n.hostname }}
                    <span v-if="isDemo" class="ml-1 rounded bg-amber-100 px-1 text-[10px] text-amber-800 dark:bg-amber-950 dark:text-amber-300">演示</span>
                  </div>
                  <div class="text-[11px] font-mono text-slate-400 truncate max-w-[220px]">
                    {{ n.os }}/{{ n.arch }}{{ n.ip_address && !hideIp ? ` · ${n.ip_address}` : '' }}
                  </div>
                </div>
              </div>
            </td>
            <td class="px-4 py-3">
              <span
                class="inline-flex rounded-full px-2 py-0.5 font-semibold"
                :class="!n.is_online
                  ? 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400'
                  : n.health_status === 'critical'
                    ? 'bg-rose-50 text-rose-700 dark:bg-rose-950 dark:text-rose-300'
                    : n.health_status === 'degraded'
                      ? 'bg-amber-50 text-amber-700 dark:bg-amber-950 dark:text-amber-300'
                      : 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300'"
              >
                {{ !n.is_online ? '离线' : n.health_status }}
              </span>
            </td>
            <td class="px-4 py-3 text-right font-mono tabular-nums whitespace-nowrap">
              <div>{{ formatRatio(n.cpu_usage_ratio) }}</div>
              <div v-if="n.cpu_logical_count" class="text-[11px] text-slate-400">{{ n.cpu_logical_count }} 核</div>
            </td>
            <td class="px-4 py-3 text-right font-mono tabular-nums whitespace-nowrap">
              <div>{{ formatRatio(n.memory_usage_ratio) }}</div>
              <div v-if="n.memory_total_bytes" class="text-[11px] text-slate-400">{{ formatBytes(n.memory_used_bytes) }} / {{ formatBytes(n.memory_total_bytes) }}</div>
            </td>
            <td class="px-4 py-3 text-right font-mono tabular-nums whitespace-nowrap">
              <div>{{ formatRatio(n.disk_usage_ratio) }}</div>
              <div v-if="n.disk_total_bytes" class="text-[11px] text-slate-400">{{ formatBytes(n.disk_used_bytes) }} / {{ formatBytes(n.disk_total_bytes) }}</div>
            </td>
            <td class="px-4 py-3 text-right font-mono">{{ n.load_1m !== null ? n.load_1m.toFixed(2) : '—' }}</td>
            <td class="px-4 py-3 text-right font-mono whitespace-nowrap">
              <span class="text-sky-600 dark:text-sky-400">{{ formatSpeed(n.network_rx_bytes_per_sec) }}</span>
              <span class="text-slate-400 mx-1">/</span>
              <span class="text-emerald-600 dark:text-emerald-400">{{ formatSpeed(n.network_tx_bytes_per_sec) }}</span>
            </td>
            <td v-if="isAdmin" class="px-4 py-3 text-right">
              <button
                type="button"
                @click="emit('edit', n, $event)"
                class="p-1 text-slate-400 hover:text-slate-700"
                title="编辑"
              >
                <Edit2 class="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                @click="emit('delete', n, $event)"
                class="p-1 text-slate-400 hover:text-rose-600"
                title="删除"
              >
                <Trash2 class="h-3.5 w-3.5" />
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>
