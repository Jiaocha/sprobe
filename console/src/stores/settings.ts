import { defineStore } from 'pinia'
import { ref } from 'vue'
import { fetchSettingsApi, saveSettingsApi, sendTestAlertApi } from '../api/client'
import { useAuthStore } from './auth'

const SETTINGS_STORAGE_KEY = 'sprobe_site_settings'

export interface GuestPolicy {
  hideNodeIp: boolean
  hideInternalMetrics: boolean
  hideOfflineNodes: boolean
}

export interface SiteSettings {
  siteTitle: string
  siteSubtitle: string
  defaultView: 'cards' | 'table'
  refreshInterval: number
  serverEndpoint: string
  globalToken: string
  alertThresholds: {
    cpuRatio: number
    memRatio: number
    diskRatio: number
    trafficRatio: number
  }
  notifications: {
    telegramEnabled: boolean
    telegramBotToken: string
    telegramChatId: string
    webhookEnabled: boolean
    webhookUrl: string
  }
  guestPolicy: GuestPolicy
}

export const defaultSettings: SiteSettings = {
  siteTitle: 'Sprobe 服务器集群监控',
  siteSubtitle: '轻量级、跨平台高精度探针集群控制台',
  defaultView: 'cards',
  refreshInterval: 10,
  serverEndpoint: 'https://sprobe-console.pages.dev/api/v1/ingest',
  globalToken: '',
  alertThresholds: {
    cpuRatio: 90,
    memRatio: 95,
    diskRatio: 90,
    trafficRatio: 80,
  },
  notifications: {
    telegramEnabled: false,
    telegramBotToken: '',
    telegramChatId: '',
    webhookEnabled: false,
    webhookUrl: '',
  },
  guestPolicy: {
    hideNodeIp: false,
    hideInternalMetrics: true,
    hideOfflineNodes: false,
  },
}

const LEGACY_PLACEHOLDER_HOST = 'monitor.example.com'

export function resolveServerEndpoint(raw?: string | null): string {
  const trimmed = (raw || '').trim()
  if (trimmed && !trimmed.includes(LEGACY_PLACEHOLDER_HOST)) {
    return trimmed
  }
  if (typeof window !== 'undefined' && window.location?.origin?.startsWith('http')) {
    return `${window.location.origin}/api/v1/ingest`
  }
  return defaultSettings.serverEndpoint
}

function mergeSiteSettings(base: SiteSettings, raw?: Partial<SiteSettings> | null): SiteSettings {
  const src = raw || {}
  const gp = src.guestPolicy || ({} as Partial<GuestPolicy>)
  const merged: SiteSettings = {
    ...base,
    ...src,
    alertThresholds: { ...base.alertThresholds, ...(src.alertThresholds || {}) },
    notifications: { ...base.notifications, ...(src.notifications || {}) },
    guestPolicy: {
      hideNodeIp: Boolean(gp.hideNodeIp ?? base.guestPolicy.hideNodeIp),
      hideInternalMetrics: (gp.hideInternalMetrics ?? base.guestPolicy.hideInternalMetrics) !== false,
      hideOfflineNodes: Boolean(gp.hideOfflineNodes ?? base.guestPolicy.hideOfflineNodes),
    },
  }
  merged.serverEndpoint = resolveServerEndpoint(merged.serverEndpoint)
  return merged
}

function loadLocalSettings(): SiteSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY)
    if (raw) {
      return mergeSiteSettings(defaultSettings, JSON.parse(raw) as Partial<SiteSettings>)
    }
  } catch (_) {}
  return mergeSiteSettings(defaultSettings)
}

type RemoteSettingsPayload = Partial<SiteSettings> & {
  passwordCustomized?: boolean
  allowDefaultHint?: boolean
}

export const useSettingsStore = defineStore('settings', () => {
  const settings = ref<SiteSettings>(loadLocalSettings())

  async function syncFromServer(explicitToken?: string | null) {
    try {
      const auth = useAuthStore()
      const activeToken = explicitToken !== undefined ? explicitToken : auth.token
      const remote = await fetchSettingsApi<RemoteSettingsPayload>(activeToken)
      if (remote && Object.keys(remote).length > 0) {
        auth.setAuthMeta({
          passwordCustomized: remote.passwordCustomized,
          allowDefaultHint: remote.allowDefaultHint,
        })
        const cleanRemote = { ...remote }
        delete cleanRemote.passwordCustomized
        delete cleanRemote.allowDefaultHint
        const merged = mergeSiteSettings(settings.value, cleanRemote)
        settings.value = merged
        localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(merged))
      }
    } catch (_) {}
  }

  async function save(next: SiteSettings): Promise<string | null> {
    const auth = useAuthStore()
    settings.value = next
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(next))
    try {
      await saveSettingsApi(next, auth.token)
      return null
    } catch (err: unknown) {
      return err instanceof Error ? err.message : '远程同步受限'
    }
  }

  async function testAlert(): Promise<void> {
    const auth = useAuthStore()
    await sendTestAlertApi(settings.value.notifications, auth.token)
  }

  return {
    settings,
    syncFromServer,
    save,
    testAlert,
  }
})
