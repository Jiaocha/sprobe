<script setup lang="ts">
import { ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { Lock } from 'lucide-vue-next'
import { DEFAULT_ADMIN_PASSWORD, useAuthStore } from '../stores/auth'

const route = useRoute()
const router = useRouter()
const auth = useAuthStore()

const password = ref('')
const errorMsg = ref('')
const submitting = ref(false)

async function handleSubmit() {
  if (!password.value.trim()) {
    errorMsg.value = '请输入管理员口令'
    return
  }
  submitting.value = true
  errorMsg.value = ''
  try {
    const ok = await auth.login(password.value)
    if (ok) {
      const target = typeof route.query.redirect === 'string' ? route.query.redirect : '/overview'
      await router.replace(target)
    } else {
      errorMsg.value = auth.allowDefaultHint
        ? `口令验证失败（演示默认口令: ${DEFAULT_ADMIN_PASSWORD}）`
        : '口令验证失败，请确认管理员密码是否正确'
    }
  } finally {
    submitting.value = false
  }
}
</script>

<template>
  <div class="mx-auto max-w-md py-16">
    <div class="rounded-2xl border border-slate-200 bg-white p-6 shadow-lg dark:border-slate-800 dark:bg-slate-900">
      <div class="flex items-center gap-3 mb-4">
        <div class="flex h-10 w-10 items-center justify-center rounded-xl bg-amber-50 text-amber-600 dark:bg-amber-950/60 dark:text-amber-400">
          <Lock class="h-5 w-5" />
        </div>
        <div>
          <h1 class="text-base font-bold">管理员认证</h1>
          <p class="text-xs text-slate-500">该视图或操作需要管理员口令凭证</p>
        </div>
      </div>

      <form @submit.prevent="handleSubmit" class="space-y-4">
        <input
          v-model="password"
          type="password"
          placeholder="请输入管理员口令"
          class="w-full rounded-lg border border-slate-300 bg-white px-3.5 py-2.5 text-sm dark:border-slate-700 dark:bg-slate-800"
        />
        <p v-if="errorMsg" class="text-xs text-rose-600 dark:text-rose-400">{{ errorMsg }}</p>
        <div class="flex items-center justify-between gap-2">
          <router-link to="/overview" class="text-xs text-slate-500 hover:underline">返回总览</router-link>
          <button
            type="submit"
            :disabled="submitting"
            class="rounded-lg bg-brand-600 px-4 py-2 text-xs font-semibold text-white hover:bg-brand-700 disabled:opacity-50"
          >
            {{ submitting ? '验证中...' : '解锁并继续' }}
          </button>
        </div>
      </form>
    </div>
  </div>
</template>
