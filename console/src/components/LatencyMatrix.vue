<script setup lang="ts">
import { Activity } from 'lucide-vue-next'

export interface LatencyTarget {
  name: string
  address: string
  rtt_ms: number | null
  loss_ratio: number
  sampled_at?: string
}

const props = defineProps<{
  targets?: LatencyTarget[] | null
}>()

function rttBarColor(rtt: number | null, loss: number) {
  if (rtt === null || loss > 0.05) return 'bg-rose-500'
  if (rtt < 80) return 'bg-emerald-500'
  if (rtt <= 160) return 'bg-amber-500'
  return 'bg-rose-500'
}

function rttTextColor(rtt: number | null, loss: number) {
  if (rtt === null || loss > 0.05) return 'text-rose-600 dark:text-rose-400'
  if (rtt < 80) return 'text-emerald-600 dark:text-emerald-400'
  if (rtt <= 160) return 'text-amber-600 dark:text-amber-400'
  return 'text-rose-600 dark:text-rose-400'
}
</script>

<template>
  <div class="rounded-lg border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-800 dark:bg-slate-900">
    <div class="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between mb-4">
      <div class="flex items-center space-x-2">
        <Activity class="h-4 w-4 text-brand-600" />
        <h3 class="text-sm font-semibold">关键网络目标 TCP RTT 延迟与连通性</h3>
      </div>
      <div class="flex items-center gap-3 text-xs text-slate-500 font-mono">
        <span class="inline-flex items-center gap-1"><span class="h-2 w-2 rounded-full bg-emerald-500"></span>优质 &lt;80ms</span>
        <span class="inline-flex items-center gap-1"><span class="h-2 w-2 rounded-full bg-amber-500"></span>跨区 80~160ms</span>
        <span class="inline-flex items-center gap-1"><span class="h-2 w-2 rounded-full bg-rose-500"></span>超时/高丢包</span>
      </div>
    </div>

    <div v-if="props.targets && props.targets.length > 0" class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
      <div
        v-for="t in props.targets"
        :key="t.address"
        class="rounded-lg border border-slate-100 bg-slate-50/50 p-3 dark:border-slate-800 dark:bg-slate-800/40"
      >
        <div class="flex items-center justify-between text-xs mb-1.5">
          <span class="font-medium text-slate-800 dark:text-slate-200 truncate">{{ t.name }}</span>
          <span class="font-mono font-bold" :class="rttTextColor(t.rtt_ms, t.loss_ratio)">
            {{ t.rtt_ms !== null ? `${t.rtt_ms.toFixed(1)} ms` : '超时' }}
          </span>
        </div>
        <div class="h-1.5 w-full rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden">
          <div
            class="h-full rounded-full transition-all"
            :class="rttBarColor(t.rtt_ms, t.loss_ratio)"
            :style="{ width: t.rtt_ms !== null ? `${Math.min((t.rtt_ms / 240) * 100, 100)}%` : '100%' }"
          ></div>
        </div>
        <div class="mt-1.5 flex justify-between text-[10px] text-slate-400 font-mono">
          <span>丢包: {{ (t.loss_ratio * 100).toFixed(1) }}%</span>
          <span>目标: {{ t.address }}</span>
        </div>
      </div>
    </div>

    <div
      v-else
      class="rounded-lg border border-dashed border-slate-200 bg-slate-50/60 p-4 text-xs text-slate-500 dark:border-slate-700 dark:bg-slate-800/30 dark:text-slate-400"
    >
      该节点尚未开启延迟探测（无真实探测数据时不展示模拟数值）。可在 <code class="font-mono">sprobe.toml</code> 的
      <code class="font-mono">[network.latency]</code> 中配置 <code class="font-mono">enabled = true</code> 与目标列表以启用真实 TCP RTT 探测。
    </div>
  </div>
</template>
