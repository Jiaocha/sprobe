import test from 'node:test'
import assert from 'node:assert/strict'
import { createPinia, setActivePinia } from 'pinia'
import { ApiError, fetchOverviewApi, fetchNodeDetailApi } from '../../src/api/client'
import { DEFAULT_ADMIN_PASSWORD, useAuthStore } from '../../src/stores/auth'
import { formatBytes, formatRatio, formatSpeed } from '../../src/utils/format'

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

test('TC-UI-002: API client rejects SPA HTML fallback and propagates HTTP errors without silent mock fallback', async () => {
  const origFetch = globalThis.fetch
  try {
    globalThis.fetch = (async () =>
      new Response('<!doctype html><html><body>SPA</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      })) as typeof fetch

    await assert.rejects(
      () => fetchOverviewApi(null),
      (err: unknown) => err instanceof ApiError && err.code === 'spa_fallback' && err.status === 502
    )

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: { code: 'unauthorized', message: 'Denied', retryable: false } }), {
        status: 401,
      })) as typeof fetch

    await assert.rejects(
      () => fetchNodeDetailApi('node-1', 'full', null),
      (err: unknown) => err instanceof ApiError && err.status === 401 && err.code === 'unauthorized'
    )
  } finally {
    globalThis.fetch = origFetch
  }
})

test('TC-UI-002: useAuthStore enforces backend 401 rejection, executes pending callback on login, and clears on logout', async () => {
  const origFetch = globalThis.fetch
  const origLocal = globalThis.localStorage
  const origSession = globalThis.sessionStorage
  ;(globalThis as Record<string, unknown>).localStorage = createMemoryStorage()
  ;(globalThis as Record<string, unknown>).sessionStorage = createMemoryStorage()
  setActivePinia(createPinia())

  try {
    const auth = useAuthStore()
    assert.equal(auth.isAdmin, false)

    let callbackInvoked = false
    const allowed = auth.requireAdmin(() => {
      callbackInvoked = true
    }, 'Need admin')
    assert.equal(allowed, false)
    assert.equal(auth.isAuthModalOpen, true)
    assert.equal(auth.authModalMessage, 'Need admin')

    // Backend explicitly rejects even default password when ADMIN_PASSWORD is customized
    globalThis.fetch = (async () => new Response(JSON.stringify({ success: false }), { status: 401 })) as typeof fetch
    const failed = await auth.login(DEFAULT_ADMIN_PASSWORD)
    assert.equal(failed, false)
    assert.equal(auth.isAdmin, false)
    assert.equal(callbackInvoked, false)

    // Valid password unlocks and invokes queued callback
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ success: true, token: 'secret-pass', allow_default_hint: false }), {
        status: 200,
      })) as typeof fetch
    const ok = await auth.login('secret-pass')
    assert.equal(ok, true)
    assert.equal(auth.isAdmin, true)
    assert.equal(auth.isAuthModalOpen, false)
    assert.equal(auth.allowDefaultHint, false)
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(callbackInvoked, true)

    // changePassword updates persisted session token and marks passwordCustomized
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ success: true, token: 'sp1.new.session.sig' }), { status: 200 })) as typeof fetch
    const chg = await auth.changePassword('secret-pass', 'new-secret-pass')
    assert.equal(chg.ok, true)
    assert.equal(auth.token, 'sp1.new.session.sig')
    assert.equal(auth.passwordCustomized, true)
    assert.equal(globalThis.localStorage.getItem('sprobe_admin_token'), 'sp1.new.session.sig')

    auth.logout()
    assert.equal(auth.isAdmin, false)
    assert.equal(globalThis.localStorage.getItem('sprobe_admin_token'), null)
  } finally {
    globalThis.fetch = origFetch
    ;(globalThis as Record<string, unknown>).localStorage = origLocal
    ;(globalThis as Record<string, unknown>).sessionStorage = origSession
  }
})

test('Format helpers render null/zero/unit boundaries accurately', () => {
  assert.equal(formatBytes(null), '—')
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(1024 ** 3), '1.0 GiB')
  assert.equal(formatSpeed(null), '—')
  assert.equal(formatSpeed(512), '512 B/s')
  assert.equal(formatSpeed(2048), '2.0 KB/s')
  assert.equal(formatRatio(null), '—')
  assert.equal(formatRatio(0.856), '85.6%')
})
