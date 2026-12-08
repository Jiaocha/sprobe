<script setup lang="ts">
import { computed } from 'vue'
import { formatBytes } from '../utils/format'

const props = defineProps<{
  outboundBytes: number | null | undefined
  limitBytes: number | null | undefined
  ratio: number | null | undefined
  compact?: boolean
}>()

const pct = computed(() => {
  if (props.ratio !== null && props.ratio !== undefined) {
    return Math.min(props.ratio * 100, 100)
  }
  if (
    typeof props.outboundBytes === 'number' &&
    typeof props.limitBytes === 'number' &&
    props.limitBytes > 0
  ) {
    return Math.min((props.outboundBytes / props.limitBytes) * 100, 100)
  }
  return 0
})

const barColor = computed(() => {
  const r = props.ratio ?? pct.value / 100
  if (r >= 1.0) return 'bg-rose-600'
  if (r >= 0.9) return 'bg-orange-500'
  if (r >= 0.8) return 'bg-amber-500'
  return 'bg-emerald-500'
})

const textColor = computed(() => {
  const r = props.ratio ?? pct.value / 100
  if (r >= 1.0) return 'text-rose-600 dark:text-rose-400'
  if (r >= 0.9) return 'text-orange-600 dark:text-orange-400'
  if (r >= 0.8) return 'text-amber-600 dark:text-amber-400'
  return 'text-slate-700 dark:text-slate-300'
})
</script>

<template>
  <div>
    <div class="flex items-center justify-between text-xs mb-1">
      <span class="text-slate-500">{{ compact ? '月结出站流量' : '当前计费周期出站累计' }}</span>
      <span class="font-mono font-semibold" :class="textColor">
        {{ formatBytes(outboundBytes) }} / {{ formatBytes(limitBytes) }} ({{ pct.toFixed(1) }}%)
      </span>
    </div>
    <div class="relative h-2 w-full rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
      <div
        class="h-full rounded-full transition-all duration-300"
        :class="barColor"
        :style="{ width: `${pct}%` }"
      ></div>
      <span
        v-if="!compact"
        class="absolute top-0 bottom-0 w-px bg-amber-700/50"
        style="left: 80%"
        title="80% 警戒线"
      ></span>
      <span
        v-if="!compact"
        class="absolute top-0 bottom-0 w-px bg-rose-700/60"
        style="left: 90%"
        title="90% 高位线"
      ></span>
    </div>
  </div>
</template>
