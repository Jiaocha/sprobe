import test from 'node:test'
import assert from 'node:assert/strict'
import { createPinia, setActivePinia } from 'pinia'
import { ApiError } from '../../src/api/client'
import { defaultSettings, resolveServerEndpoint, useSettingsStore } from '../../src/stores/settings'

function createMemoryStorage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() {
      return map.size
    },
    clear() {
      map.clear()
    },
    getItem(k: string) {
      return map.has(k) ? map.get(k)! : null
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null
    },
    removeItem(k: string) {
      map.delete(k)
    },
    setItem(k: string, v: string) {
      map.set(k, String(v))
    },
  }
}

test('useSettingsStore enforces HD-A defaults, syncs remote config, and handles 401 save/test gracefully', async () => {
  const origFetch = globalThis.fetch
  const origLocal = globalThis.localStorage
  const origSession = globalThis.sessionStorage
  ;(globalThis as Record<string, unknown>).localStorage = createMemoryStorage()
  ;(globalThis as Record<string, unknown>).sessionStorage = createMemoryStorage()
  setActivePinia(createPinia())

  try {
    // Verify HD-A threshold defaults and legacy placeholder migration
    assert.equal(defaultSettings.refreshInterval, 10)
    assert.equal(defaultSettings.alertThresholds.cpuRatio, 90)
    assert.equal(defaultSettings.alertThresholds.memRatio, 95)
    assert.equal(defaultSettings.alertThresholds.diskRatio, 90)
    assert.equal(defaultSettings.alertThresholds.trafficRatio, 80)
    assert.equal(
      resolveServerEndpoint('https://monitor.example.com/api/v1/ingest'),
      defaultSettings.serverEndpoint
    )
    assert.deepEqual(defaultSettings.guestPolicy, {
      hideNodeIp: false,
      hideInternalMetrics: true,
      hideOfflineNodes: false,
    })

    const store = useSettingsStore()

    // syncFromServer merges non-empty settings & strips transient auth meta fields
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          siteTitle: 'Synced Title',
          refreshInterval: 10,
          passwordCustomized: true,
          allowDefaultHint: false,
          guestPolicy: { hideNodeIp: true, hideInternalMetrics: true, hideOfflineNodes: false },
        }),
        { status: 200 }
      )) as typeof fetch
    await store.syncFromServer()
    assert.equal(store.settings.siteTitle, 'Synced Title')
    assert.equal(store.settings.guestPolicy.hideNodeIp, true)
    assert.equal((store.settings as unknown as Record<string, unknown>).passwordCustomized, undefined)
    assert.ok(globalThis.localStorage.getItem('sprobe_site_settings')?.includes('Synced Title'))

    // save() returns null on 200 and warning string on 401
    globalThis.fetch = (async () => new Response(JSON.stringify({ status: 'ok' }), { status: 200 })) as typeof fetch
    const saveOk = await store.save({ ...store.settings, siteTitle: 'Updated' })
    assert.equal(saveOk, null)

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: { code: 'unauthorized', message: 'Need token' } }), {
        status: 401,
      })) as typeof fetch
    const saveWarn = await store.save({ ...store.settings, siteTitle: 'LocalOnly' })
    assert.equal(saveWarn, 'Need token')

    // testAlert propagates ApiError when 401
    await assert.rejects(
      () => store.testAlert(),
      (err: unknown) => err instanceof ApiError && err.status === 401
    )
  } finally {
    globalThis.fetch = origFetch
    ;(globalThis as Record<string, unknown>).localStorage = origLocal
    ;(globalThis as Record<string, unknown>).sessionStorage = origSession
  }
})
