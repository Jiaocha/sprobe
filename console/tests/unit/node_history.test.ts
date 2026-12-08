import test from 'node:test'
import assert from 'node:assert/strict'
import { useNodeHistory } from '../../src/composables/useNodeHistory'
import type { Snapshot } from '../../src/types/contract'

function makeSnapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    schema_version: '1.0',
    snapshot_id: 's1',
    sequence: 1,
    collected_at: '2026-12-08T09:00:00Z',
    agent: { agent_id: 'a1', os: 'linux', arch: 'x86_64', labels: {} },
    host: { os_name: 'Linux', architecture: 'x86_64' },
    cpu: {
      status: 'ok',
      quality: 'measured',
      logical_count: 4,
      physical_count: 2,
      total: { usage_ratio: 0.425 },
      cores: [],
    },
    memory: {
      status: 'ok',
      quality: 'measured',
      total_bytes: 1000,
      used_bytes: 512,
      usage_ratio: 0.512,
    },
    filesystems: { status: 'ok', quality: 'measured', truncated: false, items: [] },
    disks: { status: 'ok', quality: 'measured', truncated: false, items: [] },
    network: {
      status: 'ok',
      quality: 'measured',
      truncated: false,
      interfaces: [],
    },
    load: {
      status: 'ok',
      quality: 'measured',
      average_1m: 0.1,
      average_5m: 0.1,
      average_15m: 0.1,
      average_1m_per_core: 0.05,
      processes_running: 1,
      processes_blocked: 0,
      processor_queue_length: null,
    },
    processes: {
      status: 'ok',
      quality: 'measured',
      visibility: 'public',
      count: 10,
      running_count: 1,
      sleeping_count: 9,
      blocked_count: 0,
      zombie_count: 0,
      thread_count: 10,
      truncated: false,
      top: [],
      watch: [],
    },
    uptime: { host_seconds: 100 },
    health: { status: 'ok', since: null, checks: [] },
    ...overrides,
  } as Snapshot
}

test('TC-UI-001: useNodeHistory filters non-physical/slave NICs and preserves null gaps', () => {
  const { points, pushSnapshot, reset } = useNodeHistory(3)

  // Full snapshot with mixed NIC classes & bond slave
  pushSnapshot(
    makeSnapshot({
      network: {
        status: 'ok',
        quality: 'measured',
        sampled_at: '2026-12-08T09:00:00Z',
        age_seconds: 0,
        errors: [],
        truncated: false,
        interfaces: [
          {
            name: 'eth0',
            class: 'physical',
            master: null,
            receive_bytes_per_second: 1024,
            transmit_bytes_per_second: 2048,
          } as never,
          {
            name: 'eth1-slave',
            class: 'physical',
            master: 'bond0',
            receive_bytes_per_second: 50000,
            transmit_bytes_per_second: 50000,
          } as never,
          {
            name: 'docker0',
            class: 'virtual',
            master: null,
            receive_bytes_per_second: 90000,
            transmit_bytes_per_second: 90000,
          } as never,
        ],
      },
    })
  )

  assert.equal(points.value.length, 1)
  assert.equal(points.value[0].cpu, 42.5)
  assert.equal(points.value[0].mem, 51.2)
  assert.equal(points.value[0].rx, 1024)
  assert.equal(points.value[0].tx, 2048)

  // Public projection fallback using network.physical_throughput
  pushSnapshot(
    makeSnapshot({
      cpu: {
        status: 'unsupported',
        quality: 'estimated',
        logical_count: 4,
        physical_count: 2,
        total: { usage_ratio: null },
        cores: [],
      } as never,
      network: {
        status: 'ok',
        quality: 'measured',
        sampled_at: '2026-12-08T09:00:00Z',
        age_seconds: 0,
        errors: [],
        truncated: false,
        interfaces: [],
        physical_throughput: { receive: 3072, transmit: 4096, interfaceCount: 1 },
      },
    })
  )

  assert.equal(points.value.length, 2)
  assert.equal(points.value[1].cpu, null)
  assert.equal(points.value[1].rx, 3072)
  assert.equal(points.value[1].tx, 4096)

  // Missing throughput preserves null rather than interpolating 0; respects maxPoints=3
  pushSnapshot(makeSnapshot())
  pushSnapshot(makeSnapshot())
  assert.equal(points.value.length, 3)
  assert.equal(points.value[2].rx, null)
  assert.equal(points.value[2].tx, null)

  reset()
  assert.equal(points.value.length, 0)
})
