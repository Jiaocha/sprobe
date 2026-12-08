import test from 'node:test'
import assert from 'node:assert/strict'
import { createRenderer, defineComponent } from 'vue'
import { usePolling } from '../../src/composables/usePolling'

function createHeadlessHost() {
  const listeners = new Map<string, Set<() => void>>()
  let visState: 'visible' | 'hidden' = 'visible'

  const fakeDoc = {
    get visibilityState() {
      return visState
    },
    addEventListener(type: string, cb: () => void) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)!.add(cb)
    },
    removeEventListener(type: string, cb: () => void) {
      listeners.get(type)?.delete(cb)
    },
  }

  const fakeWindow = {
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
  }

  const { createApp } = createRenderer({
    patchProp() {},
    insert() {},
    remove() {},
    createElement: (type: string) => ({ type }),
    createText: (text: string) => ({ text }),
    createComment: (text: string) => ({ text }),
    setText() {},
    setElementText() {},
    parentNode: () => null,
    nextSibling: () => null,
  })

  return {
    fakeDoc,
    fakeWindow,
    listeners,
    setVisibility(next: 'visible' | 'hidden') {
      visState = next
      for (const cb of listeners.get('visibilitychange') || []) cb()
    },
    createApp,
  }
}

test('TC-UI-003: usePolling runs on mount, pauses when hidden, aborts overlapping & unmounted calls', async () => {
  const origDoc = (globalThis as Record<string, unknown>).document
  const origWin = (globalThis as Record<string, unknown>).window
  const host = createHeadlessHost()
  ;(globalThis as Record<string, unknown>).document = host.fakeDoc
  ;(globalThis as Record<string, unknown>).window = host.fakeWindow

  try {
    const calls: AbortSignal[] = []
    let holdFirstResolve: () => void = () => {}

    let exposed: { refresh: () => Promise<void> } | null = null
    const Comp = defineComponent({
      setup() {
        exposed = usePolling(async (signal) => {
          calls.push(signal)
          if (calls.length === 1) {
            await new Promise<void>((resolve) => {
              holdFirstResolve = resolve
            })
          }
        }, 40)
        return () => null
      },
    })

    const app = host.createApp(Comp)
    app.mount({ type: 'root' })

    // Mount immediately fires call #1
    assert.equal(calls.length, 1)
    assert.equal(calls[0].aborted, false)

    // Overlapping refresh aborts previous in-flight signal
    const p2 = exposed!.refresh()
    assert.equal(calls.length, 2)
    assert.equal(calls[0].aborted, true)
    assert.equal(calls[1].aborted, false)
    holdFirstResolve()
    await p2

    // Wait for >= 1 periodic visible tick
    await new Promise((r) => setTimeout(r, 95))
    const countBeforeHide = calls.length
    assert.ok(countBeforeHide >= 3, `expected >= 3 ticks while visible, got ${countBeforeHide}`)

    // Hidden state pauses timer ticks
    host.setVisibility('hidden')
    await new Promise((r) => setTimeout(r, 95))
    assert.equal(calls.length, countBeforeHide)

    // Becoming visible triggers immediate refresh
    host.setVisibility('visible')
    assert.ok(calls.length > countBeforeHide)

    // Unmount cleans up visibility listener and aborts last signal
    const lastSignal = calls[calls.length - 1]
    app.unmount()
    assert.equal(lastSignal.aborted, true)
    assert.equal(host.listeners.get('visibilitychange')?.size ?? 0, 0)
  } finally {
    ;(globalThis as Record<string, unknown>).document = origDoc
    ;(globalThis as Record<string, unknown>).window = origWin
  }
})
