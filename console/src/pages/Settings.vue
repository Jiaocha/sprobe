<script setup lang="ts">
import { ref, onMounted, watch } from 'vue'
import {
  Bell,
  Check,
  Copy,
  Eye,
  EyeOff,
  FlaskConical,
  Key,
  KeyRound,
  Lock,
  RotateCcw,
  Save,
  Settings,
  Shield,
} from 'lucide-vue-next'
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

const currentPassword = ref('')
const newPassword = ref('')
const confirmPassword = ref('')
const showPasswords = ref(false)
const isChangingPassword = ref(false)
const passwordError = ref<string | null>(null)
const passwordSuccess = ref<string | null>(null)

async function refreshServerSettings() {
  if (!auth.isAdmin) return
  await settingsStore.syncFromServer(auth.token)
  form.value = JSON.parse(JSON.stringify(settingsStore.settings))
}

onMounted(() => {
  void refreshServerSettings()
})

watch(
  () => auth.isAdmin,
  (isAdmin) => {
    if (isAdmin) {
      void refreshServerSettings()
    }
  }
)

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

async function handleChangePassword() {
  passwordError.value = null
  passwordSuccess.value = null

  if (!currentPassword.value.trim()) {
    passwordError.value = '请输入当前管理员密码'
    return
  }
  const trimmedNew = newPassword.value.trim()
  if (trimmedNew.length < 6 || trimmedNew.length > 128 || trimmedNew !== newPassword.value) {
    passwordError.value = '新密码长度需在 6～128 位之间，且前后不能有空格'
    return
  }
  if (newPassword.value !== confirmPassword.value) {
    passwordError.value = '两次输入的新密码不一致'
    return
  }
  if (newPassword.value === currentPassword.value) {
    passwordError.value = '新密码不能与当前密码相同'
    return
  }

  isChangingPassword.value = true
  try {
    const res = await auth.changePassword(currentPassword.value, newPassword.value)
    if (res.ok) {
      currentPassword.value = ''
      newPassword.value = ''
      confirmPassword.value = ''
      passwordSuccess.value = '✓ 管理员密码已修改并持久化，旧登录凭证已自动失效'
    } else {
      passwordError.value = res.error || '修改密码失败'
    }
  } finally {
    isChangingPassword.value = false
  }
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
  <div v-if="!auth.isAdmin" class="max-w-md mx-auto py-16">
    <div class="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm dark:border-slate-800 dark:bg-slate-900 text-center space-y-4">
      <div class="mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-amber-50 text-amber-600 dark:bg-amber-950/60 dark:text-amber-400">
        <Lock class="h-6 w-6" />
      </div>
      <div>
        <h1 class="text-base font-bold">仅管理员可访问系统设置</h1>
        <p class="mt-1 text-xs text-slate-500">
          访客模式下已隐藏探针接入密钥、密码修改与告警配置等管理内容。
        </p>
      </div>
      <div class="flex items-center justify-center gap-3 pt-1">
        <router-link
          to="/overview"
          class="rounded-lg border border-slate-200 px-3.5 py-2 text-xs font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300"
        >
          返回集群总览
        </router-link>
        <button
          @click="auth.requireAdmin(undefined, '访问系统设置需要管理员权限。')"
          class="inline-flex items-center gap-1.5 rounded-lg bg-brand-600 px-4 py-2 text-xs font-semibold text-white hover:bg-brand-700 cursor-pointer"
        >
          <Lock class="h-3.5 w-3.5" /> 验证管理口令
        </button>
      </div>
    </div>
  </div>

  <div v-else class="space-y-6 max-w-4xl mx-auto pb-10">
    <div class="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between border-b border-slate-200 pb-5 dark:border-slate-800">
      <div>
        <div class="flex items-center space-x-2">
          <Settings class="h-5 w-5 text-brand-600" />
          <h1 class="text-xl font-bold tracking-tight">控制台与系统设置</h1>
        </div>
        <p class="text-xs text-slate-500 mt-1">
          管理管理员密码、游客显示策略、上报端点、全局阈值与告警通知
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

    <!-- 安全状态卡与修改密码 -->
    <div class="rounded-xl border border-amber-200 bg-white p-5 dark:border-amber-900/60 dark:bg-slate-900 space-y-4">
      <div class="flex items-center justify-between">
        <div class="flex items-center gap-2">
          <Shield class="h-4 w-4 text-amber-600" />
          <h2 class="text-sm font-semibold">边缘管理安全模型</h2>
        </div>
        <div class="flex items-center gap-2">
          <span class="text-xs font-medium text-emerald-600">管理员已验证</span>
          <button
            @click="auth.logout()"
            class="rounded-lg border border-slate-200 px-3 py-1 text-xs dark:border-slate-700 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800"
          >
            锁定退出
          </button>
        </div>
      </div>
      <p class="text-xs text-slate-500 leading-relaxed">
        <template v-if="auth.allowDefaultHint">
          当前仍在使用初始默认口令（<code class="font-mono">{{ DEFAULT_ADMIN_PASSWORD }}</code>），建议立即在下方修改为自定义强密码。
        </template>
        <template v-else>
          管理员密码已受服务端哈希与 HMAC 会话令牌保护。修改密码后，旧会话凭证将在全网边缘节点立即失效。
        </template>
      </p>

      <form @submit.prevent="handleChangePassword" class="border-t border-slate-100 dark:border-slate-800 pt-4 space-y-3">
        <div class="flex items-center justify-between">
          <div class="flex items-center gap-2 text-xs font-semibold">
            <KeyRound class="h-4 w-4 text-brand-600" />
            <span>修改管理员密码</span>
          </div>
          <button
            type="button"
            @click="showPasswords = !showPasswords"
            class="inline-flex items-center gap-1 text-[11px] text-slate-500 hover:text-slate-700 dark:hover:text-slate-300 cursor-pointer"
          >
            <EyeOff v-if="showPasswords" class="h-3.5 w-3.5" />
            <Eye v-else class="h-3.5 w-3.5" />
            <span>{{ showPasswords ? '隐藏输入' : '显示输入' }}</span>
          </button>
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
          <div>
            <label class="block text-slate-500 mb-1">当前密码</label>
            <input
              v-model="currentPassword"
              :type="showPasswords ? 'text' : 'password'"
              autocomplete="current-password"
              placeholder="输入当前管理员密码"
              class="w-full rounded-lg border border-slate-200 px-3 py-2 dark:border-slate-700 dark:bg-slate-800"
            />
          </div>
          <div>
            <label class="block text-slate-500 mb-1">新密码（至少 6 位）</label>
            <input
              v-model="newPassword"
              :type="showPasswords ? 'text' : 'password'"
              autocomplete="new-password"
              placeholder="输入新密码"
              class="w-full rounded-lg border border-slate-200 px-3 py-2 dark:border-slate-700 dark:bg-slate-800"
            />
          </div>
          <div>
            <label class="block text-slate-500 mb-1">确认新密码</label>
            <input
              v-model="confirmPassword"
              :type="showPasswords ? 'text' : 'password'"
              autocomplete="new-password"
              placeholder="再次输入新密码"
              class="w-full rounded-lg border border-slate-200 px-3 py-2 dark:border-slate-700 dark:bg-slate-800"
            />
          </div>
        </div>
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <p v-if="passwordError" class="text-xs text-rose-600 dark:text-rose-400">{{ passwordError }}</p>
            <p v-else-if="passwordSuccess" class="text-xs text-emerald-600 dark:text-emerald-400">{{ passwordSuccess }}</p>
          </div>
          <button
            type="submit"
            :disabled="isChangingPassword"
            class="rounded-lg bg-slate-900 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 dark:bg-brand-600 dark:hover:bg-brand-500 cursor-pointer"
          >
            {{ isChangingPassword ? '更新中...' : '更新密码' }}
          </button>
        </div>
      </form>
    </div>

    <!-- 游客显示与隐藏策略 -->
    <div class="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900 space-y-3">
      <div class="flex items-center gap-2">
        <EyeOff class="h-4 w-4 text-brand-600" />
        <h2 class="text-sm font-semibold">游客访问与内容隐藏策略</h2>
      </div>
      <p class="text-xs text-slate-500">
        控制未登录访客的只读界面展示范围。保存后将在所有访客视图实时生效。
      </p>
      <div class="space-y-2.5 text-xs">
        <label class="flex items-start gap-2.5 cursor-pointer">
          <input v-model="form.guestPolicy.hideInternalMetrics" type="checkbox" class="mt-0.5" />
          <span>
            <span class="font-medium text-slate-800 dark:text-slate-200">隐藏非监控管理与内部运维细节（推荐）</span>
            <span class="block text-slate-500 mt-0.5">对游客隐藏系统设置、接入指令、编辑/删除按钮、演示数据开关、WAL/Sequence 内部指标、匿名挂载点明细及未配置延迟占位卡。</span>
          </span>
        </label>
        <label class="flex items-start gap-2.5 cursor-pointer">
          <input v-model="form.guestPolicy.hideNodeIp" type="checkbox" class="mt-0.5" />
          <span>
            <span class="font-medium text-slate-800 dark:text-slate-200">游客完全隐藏节点 IP 地址</span>
            <span class="block text-slate-500 mt-0.5">勾选后游客在总览和详情页均不显示任何 IP（未勾选时仍自动脱敏为 192.236.*.* 格式）。</span>
          </span>
        </label>
        <label class="flex items-start gap-2.5 cursor-pointer">
          <input v-model="form.guestPolicy.hideOfflineNodes" type="checkbox" class="mt-0.5" />
          <span>
            <span class="font-medium text-slate-800 dark:text-slate-200">游客视图隐藏离线节点</span>
            <span class="block text-slate-500 mt-0.5">开启后未登录访客仅查看当前在线节点，已离线节点仅管理员可见。</span>
          </span>
        </label>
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
