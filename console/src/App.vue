<script setup lang="ts">
import { ref, onMounted, watch, defineAsyncComponent } from 'vue'
import { useRoute } from 'vue-router'
import { Moon, Sun, Activity, Settings, Lock } from 'lucide-vue-next'
import { useAuthStore } from './stores/auth'
import { useSettingsStore } from './stores/settings'

const AuthModal = defineAsyncComponent(() => import('./components/AuthModal.vue'))

const route = useRoute()
const auth = useAuthStore()
const settingsStore = useSettingsStore()
const isDark = ref(false)

onMounted(() => {
  void settingsStore.syncFromServer()
})

watch(
  () => auth.isAdmin,
  (isAdmin) => {
    void settingsStore.syncFromServer(isAdmin ? auth.token : null)
  }
)

function toggleDark() {
  isDark.value = !isDark.value
  document.documentElement.classList.toggle('dark', isDark.value)
}
</script>

<template>
  <div class="min-h-screen bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100 flex flex-col">
    <header class="sticky top-0 z-30 border-b border-slate-200/80 bg-white/90 backdrop-blur dark:border-slate-800 dark:bg-slate-900/90">
      <div class="max-w-7xl mx-auto px-3 sm:px-6 h-12 flex items-center justify-between gap-2">
        <div class="flex items-center gap-4 min-w-0">
          <router-link to="/overview" class="flex items-center gap-2 hover:opacity-90 transition-opacity shrink-0">
            <div class="w-7 h-7 rounded-lg bg-brand-600 flex items-center justify-center text-white font-bold text-xs shadow-sm">
              SP
            </div>
            <div class="flex items-center gap-1.5">
              <span class="font-bold text-sm tracking-tight">Sprobe</span>
              <span class="rounded bg-brand-50 px-1.5 py-0.5 text-[10px] font-semibold text-brand-700 dark:bg-brand-950 dark:text-brand-300 whitespace-nowrap">
                Console 1.2
              </span>
            </div>
          </router-link>

          <nav class="hidden md:flex items-center gap-1 text-xs font-medium">
            <router-link
              to="/overview"
              class="flex items-center gap-1.5 px-2.5 py-1 rounded-md transition-colors"
              :class="route.path.startsWith('/overview') || route.path.startsWith('/nodes')
                ? 'bg-brand-50 text-brand-700 font-semibold dark:bg-brand-950 dark:text-brand-300'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100 dark:text-slate-400 dark:hover:text-slate-100 dark:hover:bg-slate-800'"
            >
              <Activity class="h-3.5 w-3.5" />
              <span>集群总览</span>
            </router-link>

            <router-link
              v-if="auth.isAdmin"
              to="/settings"
              class="flex items-center gap-1.5 px-2.5 py-1 rounded-md transition-colors"
              :class="route.path === '/settings'
                ? 'bg-brand-50 text-brand-700 font-semibold dark:bg-brand-950 dark:text-brand-300'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100 dark:text-slate-400 dark:hover:text-slate-100 dark:hover:bg-slate-800'"
            >
              <Settings class="h-3.5 w-3.5" />
              <span>系统设置</span>
            </router-link>
          </nav>
        </div>

        <div class="flex items-center gap-2 shrink-0">
          <div class="flex md:hidden items-center gap-1 text-xs">
            <router-link to="/overview" class="p-1.5 rounded-md text-slate-600 hover:bg-slate-100 dark:text-slate-300" title="集群总览">
              <Activity class="h-4 w-4" />
            </router-link>
            <router-link v-if="auth.isAdmin" to="/settings" class="p-1.5 rounded-md text-slate-600 hover:bg-slate-100 dark:text-slate-300" title="系统设置">
              <Settings class="h-4 w-4" />
            </router-link>
          </div>

          <div v-if="auth.isAdmin" class="flex items-center gap-1 rounded-full bg-emerald-50 py-0.5 pl-2.5 pr-1 text-xs font-medium text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 whitespace-nowrap">
            <span class="inline-block w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>
            <span class="hidden sm:inline">管理员已解锁</span>
            <button
              @click="auth.logout()"
              class="ml-0.5 rounded-full p-1 hover:bg-emerald-100 dark:hover:bg-emerald-900 cursor-pointer"
              title="重新锁定"
            >
              <Lock class="h-3 w-3" />
            </button>
          </div>

          <button
            v-else
            @click="auth.requireAdmin(undefined, '当前为访客只读模式。输入管理员口令解锁完整视图与写操作。')"
            class="flex items-center gap-1 rounded-full bg-slate-100 py-0.5 px-2.5 text-xs font-medium text-slate-600 hover:bg-amber-50 hover:text-amber-700 dark:bg-slate-800 dark:text-slate-300 border border-slate-200 dark:border-slate-700 cursor-pointer whitespace-nowrap"
          >
            <Lock class="h-3 w-3 text-slate-400" />
            <span class="hidden sm:inline">访客只读</span>
            <span class="underline text-[11px]">解锁</span>
          </button>

          <button
            @click="toggleDark"
            class="rounded-md p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
            title="切换主题"
          >
            <Sun v-if="isDark" class="h-4 w-4" />
            <Moon v-else class="h-4 w-4" />
          </button>
        </div>
      </div>
    </header>

    <main class="max-w-7xl mx-auto px-3 sm:px-6 py-4 flex-1 w-full">
      <router-view />
    </main>

    <footer class="border-t border-slate-200 py-2.5 text-center text-[11px] text-slate-400 dark:border-slate-800">
      <span>Sprobe Server Probe & Console • 轻量跨平台边缘监控</span>
    </footer>

    <AuthModal v-if="auth.isAuthModalOpen" />
  </div>
</template>
