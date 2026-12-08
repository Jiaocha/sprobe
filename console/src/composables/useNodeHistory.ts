import { ref } from 'vue'
import type { Snapshot } from '../types/contract'

export interface TelemetryPoint {
  time: string
  cpu: number | null
  mem: number | null
  rx: number | null
  tx: number | null
}

/** 滑窗历史记录（最多 20 点）；严格保留 null 缺失值，禁止用 0 伪造插值 */
export function useNodeHistory(maxPoints = 20) {
  const points = ref<TelemetryPoint[]>([])

  function pushSnapshot(snap: Snapshot) {
    const label = new Date(snap.collected_at).toLocaleTimeString('zh-CN', {
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })

    const cpuRaw = snap.cpu?.total?.usage_ratio
    const memRaw = snap.memory?.usage_ratio

    // 网络速率优先从 physical 且非 master 网卡汇总，或读取 public 投影汇总
    const ifaces = snap.network?.interfaces || []
    let rxSum = 0
    let txSum = 0
    let hasRx = false
    let hasTx = false

    for (const iface of ifaces) {
      if (iface.class !== 'physical' || iface.master) continue
      if (typeof iface.receive_bytes_per_second === 'number') {
        rxSum += iface.receive_bytes_per_second
        hasRx = true
      }
      if (typeof iface.transmit_bytes_per_second === 'number') {
        txSum += iface.transmit_bytes_per_second
        hasTx = true
      }
    }

    if (!hasRx && typeof snap.network?.physical_throughput?.receive === 'number') {
      rxSum = snap.network.physical_throughput.receive
      hasRx = true
    }
    if (!hasTx && typeof snap.network?.physical_throughput?.transmit === 'number') {
      txSum = snap.network.physical_throughput.transmit
      hasTx = true
    }

    const pt: TelemetryPoint = {
      time: label,
      cpu: typeof cpuRaw === 'number' ? Number((cpuRaw * 100).toFixed(1)) : null,
      mem: typeof memRaw === 'number' ? Number((memRaw * 100).toFixed(1)) : null,
      rx: hasRx ? rxSum : null,
      tx: hasTx ? txSum : null,
    }

    points.value.push(pt)
    if (points.value.length > maxPoints) {
      points.value.shift()
    }
  }

  function reset() {
    points.value = []
  }

  return { points, pushSnapshot, reset }
}
