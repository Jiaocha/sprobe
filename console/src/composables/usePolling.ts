import { onMounted, onUnmounted } from 'vue'

/**
 * 统一轮询 Composable：
 * - 默认 10s 周期（对齐前端规范）
 * - 页面隐藏（document.visibilityState === 'hidden'）自动暂停，恢复可见时立即刷新一次
 * - 支持 AbortController 防止竞态与组件卸载泄漏
 */
export function usePolling(task: (signal: AbortSignal) => Promise<void>, intervalMs = 10_000) {
  let timer: number | null = null
  let controller: AbortController | null = null

  async function runOnce() {
    if (controller) {
      controller.abort()
    }
    controller = new AbortController()
    try {
      await task(controller.signal)
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return
      }
    }
  }

  function startTimer() {
    stopTimer()
    timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void runOnce()
      }
    }, intervalMs)
  }

  function stopTimer() {
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
  }

  function onVisibilityChange() {
    if (document.visibilityState === 'visible') {
      void runOnce()
      startTimer()
    } else {
      stopTimer()
    }
  }

  onMounted(() => {
    void runOnce()
    startTimer()
    document.addEventListener('visibilitychange', onVisibilityChange)
  })

  onUnmounted(() => {
    stopTimer()
    if (controller) controller.abort()
    document.removeEventListener('visibilitychange', onVisibilityChange)
  })

  return { refresh: runOnce }
}
