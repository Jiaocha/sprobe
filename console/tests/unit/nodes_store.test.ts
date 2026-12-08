import test from 'node:test'
import assert from 'node:assert/strict'
import { createPinia, setActivePinia } from 'pinia'
import { useNodesStore } from '../../src/stores/nodes'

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

test('TC-UI-003: useNodesStore keeps errorState explicit on API failure and isolates Demo Mode cleanly', async () => {
  const origFetch = globalThis.fetch
  const origLocal = globalThis.localStorage
  const origSession = globalThis.sessionStorage
  ;(globalThis as Record<string, unknown>).localStorage = createMemoryStorage()
  ;(globalThis as Record<string, unknown>).sessionStorage = createMemoryStorage()
  setActivePinia(createPinia())

  try {
    const store = useNodesStore()
    assert.equal(store.isDemoMode, false)

    // Backend failure sets explicit errorState instead of falling back to mockNodes
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: { code: 'upstream_down', message: 'API Offline', retryable: true } }), {
        status: 503,
      })) as typeof fetch

    await store.refreshOverview()
    assert.equal(store.isLive, false)
    assert.equal(store.isDemoMode, false)
    assert.equal(store.nodes.length, 0)
    assert.ok(store.errorState)
    assert.equal(store.errorState!.status, 503)
    assert.equal(store.errorState!.code, 'upstream_down')

    // Explicit Demo Mode loads mockNodes dynamically
    await store.enableDemoMode()
    assert.equal(store.isDemoMode, true)
    assert.ok(store.nodes.length > 0)
    assert.equal(store.errorState, null)

    // Exiting Demo Mode clears Demo flag and queries live API again
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          schema_version: '1.0',
          generated_at: '2026-12-08T09:00:00Z',
          view: 'public',
          summary: {
            total: 1,
            online: 1,
            offline: 0,
            health: { ok: 1, degraded: 0, critical: 0, unknown: 0 },
            alerts: { cpu_high: 0, memory_high: 0, disk_high: 0 },
          },
          nodes: [
            {
              agent_id: 'live-node-1',
              display_name: 'Live-Node',
              os: 'linux',
              arch: 'x86_64',
              labels: { env: 'prod' },
              health: { status: 'ok', since: null },
              kpis: {
                cpu_usage_ratio: 0.12,
                memory_usage_ratio: 0.34,
                load_average_1m: 0.25,
                uptime_seconds: 1000,
              },
              collected_at: '2026-12-08T09:00:00Z',
              online: true,
              console: {
                ip_address: '198.51.*.*',
                ip_masked: true,
                cpu_logical_count: 4,
                cpu_physical_count: 2,
                memory_total_bytes: 4294967296,
                memory_used_bytes: 1460288880,
                disk_total_bytes: 53687091200,
                disk_used_bytes: 24159191040,
                disk_usage_ratio: 0.45,
              },
            },
          ],
          next_cursor: null,
        }),
        { status: 200 }
      )) as typeof fetch

    await store.disableDemoMode()
    assert.equal(store.isDemoMode, false)
    assert.equal(store.isLive, true)
    assert.equal(store.nodes.length, 1)
    assert.equal(store.nodes[0].agent_id, 'live-node-1')
    assert.equal(store.nodes[0].ip_address, '198.51.*.*')
    assert.equal(store.nodes[0].ip_masked, true)
    assert.equal(store.nodes[0].cpu_logical_count, 4)
    assert.equal(store.nodes[0].memory_total_bytes, 4294967296)
    assert.equal(store.nodes[0].disk_total_bytes, 53687091200)
    assert.equal(store.summary?.total, 1)

    // Deleting a live node immediately updates nodes & summary and sends DELETE request when authenticated
    globalThis.localStorage.setItem('sprobe_admin_token', 'test-pass')
    setActivePinia(createPinia())
    const liveStore = useNodesStore()
    await liveStore.refreshOverview()
    assert.equal(liveStore.summary?.total, 1)

    // Updating a live node optimistically updates local state and persists via PATCH
    let patchMethod = ''
    let patchUrl = ''
    let patchBody = ''
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      patchUrl = String(input)
      patchMethod = init?.method || 'GET'
      patchBody = String(init?.body || '')
      return new Response(JSON.stringify({ status: 'updated' }), { status: 200 })
    }) as typeof fetch

    const updatedOk = await liveStore.updateNode('live-node-1', {
      display_name: 'Tokyo-Prod-01',
      region: 'JP-Tokyo',
    })
    assert.equal(updatedOk, true)
    assert.equal(patchMethod, 'PATCH')
    assert.ok(patchUrl.includes('/api/readonly/nodes/live-node-1'))
    assert.ok(patchBody.includes('Tokyo-Prod-01'))
    assert.equal(liveStore.nodes[0].display_name, 'Tokyo-Prod-01')

    // Backend PATCH failure rolls back optimistic state and sets explicit errorState
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: { code: 'db_error', message: 'Save failed' } }), {
        status: 500,
      })) as typeof fetch
    const updatedFail = await liveStore.updateNode('live-node-1', { display_name: 'Should-Rollback' })
    assert.equal(updatedFail, false)
    assert.equal(liveStore.nodes[0].display_name, 'Tokyo-Prod-01')
    assert.equal(liveStore.errorState?.status, 500)

    // Deleting a live node immediately updates nodes & summary and sends DELETE request when authenticated
    let deleteMethod = ''
    let deleteUrl = ''
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      deleteUrl = String(input)
      deleteMethod = init?.method || 'GET'
      return new Response(JSON.stringify({ status: 'deleted' }), { status: 200 })
    }) as typeof fetch

    await liveStore.deleteNode('live-node-1')
    assert.equal(liveStore.nodes.length, 0)
    assert.equal(liveStore.summary?.total, 0)
    assert.equal(liveStore.summary?.online, 0)
    assert.equal(deleteMethod, 'DELETE')
    assert.ok(deleteUrl.includes('/api/readonly/nodes/live-node-1'))
  } finally {
    globalThis.fetch = origFetch
    ;(globalThis as Record<string, unknown>).localStorage = origLocal
    ;(globalThis as Record<string, unknown>).sessionStorage = origSession
  }
})
