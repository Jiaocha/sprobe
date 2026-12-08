import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import { ApiError, verifyAdminApi } from '../api/client'

const ADMIN_TOKEN_KEY = 'sprobe_admin_token'
export const DEFAULT_ADMIN_PASSWORD = 'sprobe2026'

export const useAuthStore = defineStore('auth', () => {
  const token = ref<string>(readInitialToken())
  const isAuthModalOpen = ref(false)
  const authModalMessage = ref(
    '当前为公开只读模式。为了保障系统安全与配置完整，管理操作需要验证管理员口令。'
  )
  let pendingCallback: (() => void) | null = null

  function readInitialToken(): string {
    try {
      return sessionStorage.getItem(ADMIN_TOKEN_KEY) || localStorage.getItem(ADMIN_TOKEN_KEY) || ''
    } catch (_) {
      return ''
    }
  }

  const isAdmin = computed(() => Boolean(token.value))

  function requireAdmin(callback?: () => void, customMsg?: string): boolean {
    if (isAdmin.value) {
      if (callback) callback()
      return true
    }
    pendingCallback = callback || null
    authModalMessage.value =
      customMsg ||
      '当前为访客只读模式。增删改节点与系统告警设置需要管理员权限。'
    isAuthModalOpen.value = true
    return false
  }

  async function login(inputPassword: string): Promise<boolean> {
    const trimmed = inputPassword.trim()
    if (!trimmed) return false

    let ok = false
    try {
      ok = await verifyAdminApi(trimmed)
    } catch (err) {
      // 仅当纯静态无后端本地预览且口令匹配演示口令时放行，避免后端报错掩盖校验
      if (err instanceof ApiError && err.status >= 500 && trimmed === DEFAULT_ADMIN_PASSWORD) {
        ok = true
      } else if (!(err instanceof ApiError) && trimmed === DEFAULT_ADMIN_PASSWORD) {
        ok = true
      }
    }

    if (ok) {
      token.value = trimmed
      try {
        sessionStorage.setItem(ADMIN_TOKEN_KEY, trimmed)
        localStorage.setItem(ADMIN_TOKEN_KEY, trimmed)
      } catch (_) {}
      isAuthModalOpen.value = false
      if (pendingCallback) {
        const cb = pendingCallback
        pendingCallback = null
        setTimeout(() => cb(), 60)
      }
      return true
    }
    return false
  }

  function logout() {
    token.value = ''
    pendingCallback = null
    try {
      sessionStorage.removeItem(ADMIN_TOKEN_KEY)
      localStorage.removeItem(ADMIN_TOKEN_KEY)
    } catch (_) {}
  }

  function closeModal() {
    isAuthModalOpen.value = false
    pendingCallback = null
  }

  return {
    token,
    isAdmin,
    isAuthModalOpen,
    authModalMessage,
    requireAdmin,
    login,
    logout,
    closeModal,
  }
})
