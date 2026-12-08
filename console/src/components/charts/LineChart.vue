<script setup lang="ts">
import { computed } from 'vue'

export interface ChartSeries {
  name: string
  color: string
  values: Array<number | null>
}

const props = withDefaults(
  defineProps<{
    labels: string[]
    series: ChartSeries[]
    maxValue?: number
    unit?: string
  }>(),
  { maxValue: undefined, unit: '' }
)

const width = 460
const height = 112
const padX = 8
const padY = 10

const ceiling = computed(() => {
  if (typeof props.maxValue === 'number' && props.maxValue > 0) return props.maxValue
  let m = 1
  for (const s of props.series) {
    for (const v of s.values) {
      if (typeof v === 'number' && v > m) m = v
    }
  }
  return m * 1.15
})

const chartId = Math.random().toString(36).slice(2, 8)

/** 按真实 null 缺失切分多段 SVG 路径（绝不将 null 填充成 0） */
function buildPaths(values: Array<number | null>): Array<{ line: string; area: string }> {
  const n = Math.max(values.length - 1, 1)
  const segments: Array<Array<[number, number]>> = []
  let current: Array<[number, number]> = []

  values.forEach((v, idx) => {
    if (v === null || v === undefined || Number.isNaN(v)) {
      if (current.length >= 2) segments.push(current)
      current = []
      return
    }
    const x = padX + (idx / n) * (width - padX * 2)
    const ratio = Math.min(Math.max(v / ceiling.value, 0), 1)
    const y = height - padY - ratio * (height - padY * 2)
    current.push([x, y])
  })
  if (current.length >= 2) segments.push(current)

  return segments.map((pts) => {
    const line = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ')
    const baseY = (height - padY).toFixed(1)
    const area = `${line} L${pts[pts.length - 1][0].toFixed(1)},${baseY} L${pts[0][0].toFixed(1)},${baseY} Z`
    return { line, area }
  })
}

const renderedSeries = computed(() =>
  props.series.map((s, idx) => ({
    ...s,
    gradId: `lc-${chartId}-${idx}`,
    paths: buildPaths(s.values),
    latest: [...s.values].reverse().find((v) => v !== null && v !== undefined) ?? null,
  }))
)
</script>

<template>
  <div class="w-full">
    <div class="flex flex-wrap items-center justify-between gap-2 text-xs mb-1.5">
      <div class="flex items-center gap-4">
        <span
          v-for="s in renderedSeries"
          :key="s.name"
          class="inline-flex items-center gap-1.5 font-mono"
        >
          <span class="inline-block h-2 w-2 rounded-full" :style="{ backgroundColor: s.color }"></span>
          <span class="text-slate-600 dark:text-slate-300">{{ s.name }}</span>
          <strong class="text-slate-900 dark:text-slate-100 tabular-nums">
            {{ s.latest !== null ? `${s.latest}${unit}` : '—' }}
          </strong>
        </span>
      </div>
      <span class="text-[11px] text-slate-400 font-mono">
        {{ labels.length ? `${labels[0]} ~ ${labels[labels.length - 1]}` : '等待采样' }}
      </span>
    </div>

    <svg
      :viewBox="`0 0 ${width} ${height}`"
      class="w-full h-28 rounded-lg bg-slate-50/70 dark:bg-slate-950/50 border border-slate-100 dark:border-slate-800"
      preserveAspectRatio="none"
    >
      <defs>
        <linearGradient v-for="s in renderedSeries" :key="s.gradId" :id="s.gradId" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" :stop-color="s.color" stop-opacity="0.22" />
          <stop offset="100%" :stop-color="s.color" stop-opacity="0.01" />
        </linearGradient>
      </defs>
      <line :x1="padX" :y1="height * 0.25" :x2="width - padX" :y2="height * 0.25" stroke="currentColor" class="text-slate-200 dark:text-slate-800" stroke-dasharray="3 3" />
      <line :x1="padX" :y1="height * 0.5" :x2="width - padX" :y2="height * 0.5" stroke="currentColor" class="text-slate-200 dark:text-slate-800" stroke-dasharray="3 3" />
      <line :x1="padX" :y1="height * 0.75" :x2="width - padX" :y2="height * 0.75" stroke="currentColor" class="text-slate-200 dark:text-slate-800" stroke-dasharray="3 3" />
      <template v-for="s in renderedSeries" :key="s.name">
        <path v-for="(seg, i) in s.paths" :key="`a-${i}`" :d="seg.area" :fill="`url(#${s.gradId})`" />
        <path
          v-for="(seg, i) in s.paths"
          :key="`l-${i}`"
          :d="seg.line"
          fill="none"
          :stroke="s.color"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      </template>
    </svg>
  </div>
</template>
