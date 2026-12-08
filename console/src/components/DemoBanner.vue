<script setup lang="ts">
import { AlertTriangle, FlaskConical, RefreshCw } from 'lucide-vue-next'
import { useAuthStore } from '../stores/auth'
import { useNodesStore } from '../stores/nodes'

const auth = useAuthStore()
const store = useNodesStore()
</script>

<template>
  <!-- 演示模式醒目全局横幅（杜绝离线假数据冒充真实节点） -->
  <div
    v-if="store.isDemoMode"
    role="status"
    class="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-300 bg-amber-50 px-4 py-2.5 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-200"
  >
    <div class="flex items-center gap-2">
      <FlaskConical class="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
      <span>
        <strong>演示模式（Mock 数据）</strong>：当前展示为内置示例节点，不代表线上实时探针数据。
      </span>
    </div>
    <button
      @click="store.disableDemoMode()"
      class="rounded-md bg-amber-600 px-2.5 py-1 font-medium text-white hover:bg-amber-700 transition-colors cursor-pointer"
    >
      切换回实时 API
    </button>
  </div>

  <!-- 实时 API 请求异常显式错误横幅 -->
  <div
    v-else-if="store.errorState"
    role="alert"
    class="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-rose-300 bg-rose-50 px-4 py-2.5 text-xs text-rose-900 dark:border-rose-800 dark:bg-rose-950/50 dark:text-rose-200"
  >
    <div class="flex items-center gap-2">
      <AlertTriangle class="h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400" />
      <span>
        <strong>实时数据获取失败</strong>（{{ store.errorState.code }}）：{{ store.errorState.message }}
        <span v-if="store.lastUpdatedAt" class="ml-1 opacity-75">
          · 保留上次快照 ({{ new Date(store.lastUpdatedAt).toLocaleTimeString() }})
        </span>
      </span>
    </div>
    <div class="flex items-center gap-2">
      <button
        @click="store.refreshOverview()"
        class="inline-flex items-center gap-1 rounded-md border border-rose-300 bg-white px-2.5 py-1 font-medium text-rose-700 hover:bg-rose-100 dark:border-rose-700 dark:bg-slate-900 dark:text-rose-300 cursor-pointer"
      >
        <RefreshCw class="h-3 w-3" />
        重试
      </button>
      <button
        v-if="auth.isAdmin"
        @click="store.enableDemoMode()"
        class="rounded-md bg-slate-800 px-2.5 py-1 font-medium text-white hover:bg-slate-700 dark:bg-slate-700 cursor-pointer"
      >
        开启演示数据
      </button>
    </div>
  </div>
</template>
