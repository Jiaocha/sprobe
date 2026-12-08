<script setup lang="ts">
import { ref } from 'vue'
import { Bell, Check, Copy, FlaskConical, Key, Lock, RotateCcw, Save, Settings, Shield } from 'lucide-vue-next'
import { useAuthStore, DEFAULT_ADMIN_PASSWORD } from '../stores/auth'
import { useNodesStore } from '../stores/nodes'
import { useSettingsStore, type SiteSettings } from '../stores/settings'

const auth = useAuthStore()
const nodesStore = useNodesStore()
const settingsStore = useSettingsStore()

const form = ref<SiteSettings>(JSON.parse(JSON.stringify(settingsStore.settings)))
const isSaved = ref(false)
const saveWarning = ref<string | null>(null)
const copiedToken = ref(false)
const isTestingAlert = ref(false)
const testAlertResult = ref<string | null>(null)
const demoResetNotice = ref<string | null>(null)

function handleSave() {
  auth.requireAdmin(async () => {
    saveWarning.value = null
    const err = await settingsStore.save(JSON.parse(JSON.stringify(form.value)))
    if (err) saveWarning.value = err
    isSaved.value = true
    setTimeout(() => {
      isSaved.value = false
    }, 2500)
  }, '保存系统与告警设置需要管理员权限。')
}

function handleTestAlert() {
  auth.requireAdmin(async () => {
    isTestingAlert.value = true
    testAlertResult.value = null
    try {
      await settingsStore.save(JSON.parse(JSON.stringify(form.value)))
      await settingsStore.testAlert()
      testAlertResult.value = '✓ 测试告警已通过边缘节点成功发出'
    } catch (err: unknown) {
      testAlertResult.value = `⚠️ 发送失败: ${err instanceof Error ? err.message : '请检查配置'}`
    } finally {
      isTestingAlert.value = false
    }
  }, '触发测试告警需要管理员权限。')
}

function generateRandomToken() {
  auth.requireAdmin(() => {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
    let result = 'sprobe-'
    for (let i = 0; i < 24; i += 1) {
      result += chars.charAt(Math.floor(Math.random() * chars.length))
    }
    form.value.globalToken = result
  }, '生成全局 Token 需要管理员权限。')
}

function copyToken() {
  if (!form.value.globalToken) return
  void navigator.clipboard.writeText(form.value.globalToken)
  copiedToken.value = true
  setTimeout(() => {
    copiedToken.value = false
  }, 2000)
}

function handleResetDemo() {
  auth.requireAdmin(async () => {
    await nodesStore.resetDemoDefaults()
    demoResetNotice.value = '✓ 已加载预设演示数据集'
  }, '重置演示数据需要管理员权限。')
}
</script>

<template>
  <div class="space-y-6 max-w-4xl mx-auto pb-10">
    <div class="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between border-b border-slate-200 pb-5 dark:border-slate-800">
      <div>
        <div class="flex items-center space-x-2">
          <Settings class="h-5 w-5 text-brand-600" />
          <h1 class="text-xl font-bold tracking-tight">控制台与系统设置</h1>
        </div>
        <p class="text-xs text-slate-500 mt-1">
          管理上报端点、全局阈值、Webhook/Telegram 告警通知与演示数据集开关
        </p>
      </div>

      <button
        @click="handleSave"
        class="inline-flex items-center gap-1.5 rounded-lg bg-brand-600 px-4 py-2 text-xs font-semibold text-white hover:bg-brand-500 cursor-pointer"
      >
        <Check v-if="isSaved" class="h-4 w-4 text-emerald-300" />
        <Save v-else class="h-4 w-4" />
        <span>{{ isSaved ? '已保存' : '保存设置' }}</span>
      </button>
    </div>

    <div v-if="saveWarning" class="rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-800 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
      已保存至本地浏览器；边缘同步提示：{{ saveWarning }}
    </div>

    <!-- 安全状态卡 -->
    <div class="rounded-xl border border-amber-200 bg-white p-5 dark:border-amber-900/60 dark:bg-slate-900 space-y-3">
      <div class="flex items-center justify-between">
        <div class="flex items-center gap-2">
          <Shield class="h-4 w-4 text-amber-600" />
          <h2 class="text-sm font-semibold">边缘管理安全模型</h2>
        </div>
        <span class="text-xs font-medium" :class="auth.isAdmin ? 'text-emerald-600' : 'text-slate-500'">
          {{ auth.isAdmin ? '管理员已验证' : '访客只读模式' }}
        </span>
      </div>
      <p class="text-xs text-slate-500 leading-relaxed">
        管理口令由 Cloudflare Pages 环境变量 <code class="font-mono">ADMIN_PASSWORD</code> 服务端校验（演示默认口令：<code class="font-mono">{{ DEFAULT_ADMIN_PASSWORD }}</code>）。未登录访客仅可查看脱敏后的总览与公共状态。
      </p>
      <div class="flex gap-2">
        <button
          v-if="!auth.isAdmin"
          @click="auth.requireAdmin()"
          class="inline-flex items-center gap-1 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white cursor-pointer"
        >
          <Lock class="h-3.5 w-3.5" /> 验证管理口令
        </button>
        <button
          v-else
          @click="auth.logout()"
          class="rounded-lg border border-slate-200 px-3 py-1.5 text-xs dark:border-slate-700 cursor-pointer"
        >
          锁定退出
        </button>
      </div>
    </div>

    <!-- 探针接入与阈值 -->
    <div class="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900 space-y-4">
      <div class="flex items-center gap-2">
        <Key class="h-4 w-4 text-brand-600" />
        <h2 class="text-sm font-semibold">探针接入与告警阈值</h2>
      </div>
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
        <div>
          <label class="block text-slate-500 mb-1">Ingest 上报端点</label>
          <input v-model="form.serverEndpoint" type="text" class="w-full rounded-lg border border-slate-200 px-3 py-2 font-mono dark:border-slate-700 dark:bg-slate-800" />
        </div>
        <div>
          <label class="block text-slate-500 mb-1">Agent Bearer Token</label>
          <div class="flex gap-1.5">
            <input v-model="form.globalToken" type="text" placeholder="环境变量 SPROBE_TOKEN" class="flex-1 rounded-lg border border-slate-200 px-3 py-2 font-mono dark:border-slate-700 dark:bg-slate-800" />
            <button @click="generateRandomToken" class="rounded-lg border px-2.5 dark:border-slate-700">随机</button>
            <button @click="copyToken" class="rounded-lg border px-2.5 dark:border-slate-700">
              <Check v-if="copiedToken" class="h-3.5 w-3.5 text-emerald-500" />
              <Copy v-else class="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
        <div>
          <label class="block text-slate-500 mb-1">CPU 告警阈值 (%)</label>
          <input v-model.number="form.alertThresholds.cpuRatio" type="number" class="w-full rounded-lg border border-slate-200 px-3 py-2 font-mono dark:border-slate-700 dark:bg-slate-800" />
        </div>
        <div>
          <label class="block text-slate-500 mb-1">内存告警阈值 (%)</label>
          <input v-model.number="form.alertThresholds.memRatio" type="number" class="w-full rounded-lg border border-slate-200 px-3 py-2 font-mono dark:border-slate-700 dark:bg-slate-800" />
        </div>
      </div>
    </div>

    <!-- 通知渠道 -->
    <div class="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900 space-y-4">
      <div class="flex items-center justify-between">
        <div class="flex items-center gap-2">
          <Bell class="h-4 w-4 text-brand-600" />
          <h2 class="text-sm font-semibold">通知渠道 (0 KV 边缘直发)</h2>
        </div>
        <button
          @click="handleTestAlert"
          :disabled="isTestingAlert"
          class="rounded-lg border border-slate-200 px-3 py-1 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 cursor-pointer"
        >
          {{ isTestingAlert ? '发送中...' : '发送测试告警' }}
        </button>
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
        <div class="space-y-2">
          <label class="inline-flex items-center gap-2 font-medium">
            <input v-model="form.notifications.webhookEnabled" type="checkbox" /> 启用 Webhook (飞书/钉钉/Slack)
          </label>
          <input v-model="form.notifications.webhookUrl" type="text" placeholder="https://..." class="w-full rounded-lg border border-slate-200 px-3 py-2 font-mono dark:border-slate-700 dark:bg-slate-800" />
        </div>
        <div class="space-y-2">
          <label class="inline-flex items-center gap-2 font-medium">
            <input v-model="form.notifications.telegramEnabled" type="checkbox" /> 启用 Telegram Bot
          </label>
          <input v-model="form.notifications.telegramBotToken" type="text" placeholder="Bot Token" class="w-full rounded-lg border border-slate-200 px-3 py-2 font-mono dark:border-slate-700 dark:bg-slate-800" />
          <input v-model="form.notifications.telegramChatId" type="text" placeholder="Chat ID" class="w-full rounded-lg border border-slate-200 px-3 py-2 font-mono dark:border-slate-700 dark:bg-slate-800" />
        </div>
      </div>

      <p v-if="testAlertResult" class="text-xs font-medium text-brand-600 dark:text-brand-400">{{ testAlertResult }}</p>
    </div>

    <!-- 演示数据集开关 -->
    <div class="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900 space-y-2">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="flex items-center gap-2 text-xs">
          <FlaskConical class="h-4 w-4 text-amber-600" />
          <span>演示数据隔离控制（仅按需动态加载模拟快照）</span>
        </div>
        <div class="flex gap-2">
          <button @click="handleResetDemo" class="inline-flex items-center gap-1 rounded-lg border border-amber-300 px-3 py-1.5 text-xs font-medium text-amber-800 dark:border-amber-800 dark:text-amber-200 cursor-pointer">
            <RotateCcw class="h-3.5 w-3.5" /> 加载/重置演示数据
          </button>
          <button
            v-if="nodesStore.isDemoMode"
            @click="nodesStore.disableDemoMode()"
            class="rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-medium text-white cursor-pointer"
          >
            退出演示模式
          </button>
        </div>
      </div>
      <p v-if="demoResetNotice" class="text-xs font-medium text-amber-700 dark:text-amber-300">{{ demoResetNotice }}</p>
    </div>
  </div>
</template>
