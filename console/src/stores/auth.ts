import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import { ApiError, changePasswordApi, verifyAdminApi } from '../api/client'

const ADMIN_TOKEN_KEY = 'sprobe_admin_token'
export const DEFAULT_ADMIN_PASSWORD = 'sprobe2026'

export const useAuthStore = defineStore('auth', () => {
  const token = ref<string>(readInitialToken())
  const isAuthModalOpen = ref(false)
  const passwordCustomized = ref(false)
  const allowDefaultHint = ref(false)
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

  function persistToken(nextToken: string) {
    token.value = nextToken
    try {
      if (nextToken) {
        sessionStorage.setItem(ADMIN_TOKEN_KEY, nextToken)
        localStorage.setItem(ADMIN_TOKEN_KEY, nextToken)
      } else {
        sessionStorage.removeItem(ADMIN_TOKEN_KEY)
        localStorage.removeItem(ADMIN_TOKEN_KEY)
      }
    } catch (_) {}
  }

  function setAuthMeta(meta?: { passwordCustomized?: boolean; allowDefaultHint?: boolean }) {
    if (typeof meta?.passwordCustomized === 'boolean') {
      passwordCustomized.value = meta.passwordCustomized
    }
    if (typeof meta?.allowDefaultHint === 'boolean') {
      allowDefaultHint.value = meta.allowDefaultHint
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
    let nextToken = trimmed
    try {
      const res = await verifyAdminApi(trimmed)
      ok = res.success
      if (res.token) nextToken = res.token
      setAuthMeta({
        passwordCustomized: res.password_customized,
        allowDefaultHint: res.allow_default_hint,
      })
    } catch (err) {
      // 仅当纯静态无后端本地预览且未自定义密码、口令匹配演示口令时放行
      const isStaticOffline = (err instanceof ApiError && err.status === 502) || !(err instanceof ApiError)
      if (!passwordCustomized.value && isStaticOffline && trimmed === DEFAULT_ADMIN_PASSWORD) {
        ok = true
        allowDefaultHint.value = true
      }
    }

    if (ok) {
      persistToken(nextToken)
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

  async function changePassword(
    currentPassword: string,
    newPassword: string
  ): Promise<{ ok: boolean; error?: string }> {
    if (!token.value) {
      return { ok: false, error: '请先验证管理员权限' }
    }
    try {
      const res = await changePasswordApi(currentPassword, newPassword, token.value)
      if (res.success && res.token) {
        persistToken(res.token)
        passwordCustomized.value = true
        allowDefaultHint.value = false
        return { ok: true }
      }
      return { ok: false, error: '修改密码未返回有效凭证' }
    } catch (err: unknown) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : '修改密码失败',
      }
    }
  }

  function logout() {
    pendingCallback = null
    persistToken('')
  }

  function closeModal() {
    isAuthModalOpen.value = false
    pendingCallback = null
  }

  return {
    token,
    isAdmin,
    isAuthModalOpen,
    passwordCustomized,
    allowDefaultHint,
    authModalMessage,
    setAuthMeta,
    requireAdmin,
    login,
    changePassword,
    logout,
    closeModal,
  }
})
