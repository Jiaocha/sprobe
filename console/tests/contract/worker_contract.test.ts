import test from 'node:test'
import assert from 'node:assert/strict'
import worker from '../../public/_worker.js'

function installMockCaches() {
  const store = new Map<string, { body: string; headers: [string, string][] }>()
  ;(globalThis as Record<string, unknown>).caches = {
    default: {
      async match(key: string) {
        const hit = store.get(String(key))
        if (!hit) return undefined
        return new Response(hit.body, { headers: hit.headers })
      },
      async put(key: string, res: Response) {
        const body = await res.text()
        const headers: [string, string][] = []
        res.headers.forEach((v, k) => headers.push([k, v]))
        store.set(String(key), { body, headers })
      },
    },
  }
}

installMockCaches()

const TEST_ENV = { ADMIN_PASSWORD: 'test-admin-password' }

function makeValidSnapshot(sequence = 1) {
  return {
    schema_version: '1.0',
    snapshot_id: `snap-${sequence}`,
    sequence,
    collected_at: new Date().toISOString(),
    agent: {
      agent_id: 'agent-edge-001',
      hostname: 'secret-prod-host.internal',
      os: 'linux',
      arch: 'x86_64',
      labels: {
        env: 'production',
        region: 'US-West',
        display_name: 'Edge-Node-01',
        internal_secret_tag: 'do-not-leak',
      },
    },
    host: {
      hostname: 'secret-prod-host.internal',
      os_name: 'Debian 12',
      architecture: 'x86_64',
    },
    collection: { duration_ms: 12 },
    cpu: {
      status: 'ok',
      quality: 'measured',
      logical_count: 4,
      physical_count: 2,
      total: { usage_ratio: 0.23, iowait_ratio: 0.01 },
      cores: [{ core: 0, usage_ratio: 0.23 }],
    },
    memory: {
      status: 'ok',
      quality: 'measured',
      total_bytes: 8589934592,
      used_bytes: 4294967296,
      usage_ratio: 0.5,
    },
    filesystems: {
      status: 'ok',
      quality: 'measured',
      truncated: false,
      items: [
        {
          device: '/dev/nvme0n1p1',
          mountpoint: '/var/lib/secret-mount',
          fstype: 'ext4',
          read_only: false,
          total_bytes: 100000,
          used_bytes: 60000,
          usage_ratio: 0.6,
        },
      ],
    },
    disks: {
      status: 'ok',
      quality: 'measured',
      truncated: false,
      items: [{ name: 'nvme0n1', read_bytes_total: 1024 }],
    },
    network: {
      status: 'ok',
      quality: 'measured',
      truncated: false,
      cycle_outbound_bytes: 10240,
      cycle_limit_bytes: 1048576,
      cycle_outbound_ratio: 0.01,
      latency: {
        targets: [{ name: 'CF', address: '1.1.1.1:443', rtt_ms: 1.2, loss_ratio: 0 }],
      },
      interfaces: [
        {
          name: 'eth0',
          class: 'physical',
          master: null,
          receive_bytes_per_second: 2048,
          transmit_bytes_per_second: 4096,
        },
        {
          name: 'docker0',
          class: 'virtual',
          master: null,
          receive_bytes_per_second: 99999,
          transmit_bytes_per_second: 99999,
        },
      ],
    },
    load: {
      status: 'ok',
      quality: 'measured',
      average_1m: 0.42,
      average_5m: 0.35,
      average_15m: 0.3,
      processor_queue_length: null,
    },
    processes: {
      status: 'ok',
      quality: 'measured',
      count: 42,
      running_count: 2,
      sleeping_count: 40,
      blocked_count: 0,
      zombie_count: 0,
      thread_count: 88,
      truncated: false,
      top: [{ pid: 1, name: 'systemd', cpu_usage_ratio: 0.01, rss_bytes: 4096 }],
      watch: [],
    },
    uptime: { host_seconds: 3600 },
    health: { status: 'ok', since: null, checks: [] },
  }
}

test('TC-EDG-002: POST /api/v1/ingest intercepts forbidden shorthand keys with 422', async () => {
  const badCpu = makeValidSnapshot(1) as Record<string, unknown>
  ;(badCpu.cpu as Record<string, unknown>).usage_ratio = 0.5

  const resCpu = await worker.fetch(
    new Request('https://example.test/api/v1/ingest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        schema_version: '1.0',
        batch_id: 'batch-bad-cpu',
        agent_id: 'agent-edge-001',
        instance_id: 'inst-1',
        snapshots: [badCpu],
      }),
    }),
    TEST_ENV
  )
  assert.equal(resCpu.status, 422)

  const badIface = makeValidSnapshot(1) as Record<string, unknown>
  ;((badIface.network as Record<string, unknown>).interfaces as Record<string, unknown>[])[0].rx = 100
  const resIface = await worker.fetch(
    new Request('https://example.test/api/v1/ingest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        schema_version: '1.0',
        batch_id: 'batch-bad-iface',
        agent_id: 'agent-edge-001',
        instance_id: 'inst-1',
        snapshots: [badIface],
      }),
    }),
    TEST_ENV
  )
  assert.equal(resIface.status, 422)
})

test('TC-EDG-002: POST /api/v1/ingest returns accepted & deduplicates identical batch_id', async () => {
  const payload = {
    schema_version: '1.0',
    batch_id: 'batch-ok-1',
    agent_id: 'agent-edge-001',
    instance_id: 'inst-1',
    snapshots: [makeValidSnapshot(1)],
  }

  const first = await worker.fetch(
    new Request('https://example.test/api/v1/ingest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sprobe-Batch-Id': 'batch-ok-1' },
      body: JSON.stringify(payload),
    }),
    TEST_ENV
  )
  assert.equal(first.status, 200)
  const firstJson = (await first.json()) as Record<string, unknown>
  assert.equal(firstJson.status, 'accepted')
  assert.equal(firstJson.accepted, 1)
  assert.equal(firstJson.duplicates, 0)

  const dup = await worker.fetch(
    new Request('https://example.test/api/v1/ingest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sprobe-Batch-Id': 'batch-ok-1' },
      body: JSON.stringify(payload),
    }),
    TEST_ENV
  )
  assert.equal(dup.status, 200)
  const dupJson = (await dup.json()) as Record<string, unknown>
  assert.equal(dupJson.status, 'accepted')
  assert.equal(dupJson.accepted, 0)
  assert.equal(dupJson.duplicates, 1)
})

test('TC-EDG-001 & TC-EDG-003: overview/detail view=public strips secrets while view=full requires admin auth', async () => {
  // Heartbeat updates runtime wal_snapshots count
  const hb = await worker.fetch(
    new Request('https://example.test/api/v1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent_id: 'agent-edge-001', wal_snapshots: 3 }),
    }),
    TEST_ENV
  )
  assert.equal(hb.status, 200)

  // Public overview works & supports ETag 304
  const ovRes = await worker.fetch(new Request('https://example.test/api/readonly/overview'), TEST_ENV)
  assert.equal(ovRes.status, 200)
  const etag = ovRes.headers.get('ETag')
  assert.ok(etag)
  const ovJson = (await ovRes.json()) as {
    schema_version: string
    view: string
    nodes: Array<Record<string, unknown>>
  }
  assert.equal(ovJson.schema_version, '1.0')
  assert.equal(ovJson.view, 'public')
  assert.equal(ovJson.nodes.length, 1)
  assert.equal((ovJson.nodes[0].labels as Record<string, unknown>).internal_secret_tag, undefined)
  assert.equal((ovJson.nodes[0].console as Record<string, unknown>).hostname, undefined)
  assert.equal((ovJson.nodes[0].console as Record<string, unknown>).wal_snapshots, 3)

  const ov304 = await worker.fetch(
    new Request('https://example.test/api/readonly/overview', {
      headers: { 'If-None-Match': etag! },
    }),
    TEST_ENV
  )
  assert.equal(ov304.status, 304)

  // view=full requires auth on both overview & detail
  const ovUnauth = await worker.fetch(new Request('https://example.test/api/readonly/overview?view=full'), TEST_ENV)
  assert.equal(ovUnauth.status, 401)
  const detailUnauth = await worker.fetch(
    new Request('https://example.test/api/readonly/nodes/agent-edge-001?view=full'),
    TEST_ENV
  )
  assert.equal(detailUnauth.status, 401)

  // Public detail anonymizes mountpoints/disks/interfaces/top while preserving physical_throughput & latency
  const detailPub = await worker.fetch(
    new Request('https://example.test/api/readonly/nodes/agent-edge-001?view=public'),
    TEST_ENV
  )
  assert.equal(detailPub.status, 200)
  const pubBody = (await detailPub.json()) as { snapshot: Record<string, unknown> }
  const pubSnap = pubBody.snapshot
  assert.equal((pubSnap.filesystems as { items: Array<{ mountpoint: string }> }).items[0].mountpoint, 'volume-1')
  assert.equal((pubSnap.disks as { items: unknown[] }).items.length, 0)
  assert.equal((pubSnap.processes as { top: unknown[] }).top.length, 0)
  assert.deepEqual((pubSnap.network as { physical_throughput: unknown }).physical_throughput, {
    receive: 2048,
    transmit: 4096,
    interfaceCount: 1,
  })
  assert.ok((pubSnap.network as { latency?: unknown }).latency)

  // Admin auth + full detail exposes full mountpoints & interfaces
  const authBad = await worker.fetch(
    new Request('https://example.test/api/auth/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'wrong' }),
    }),
    TEST_ENV
  )
  assert.equal(authBad.status, 401)

  const detailFull = await worker.fetch(
    new Request('https://example.test/api/readonly/nodes/agent-edge-001?view=full', {
      headers: { Authorization: `Bearer ${TEST_ENV.ADMIN_PASSWORD}` },
    }),
    TEST_ENV
  )
  assert.equal(detailFull.status, 200)
  const fullBody = (await detailFull.json()) as { snapshot: Record<string, unknown> }
  assert.equal(
    (fullBody.snapshot.filesystems as { items: Array<{ mountpoint: string }> }).items[0].mountpoint,
    '/var/lib/secret-mount'
  )
  assert.equal((fullBody.snapshot.network as { interfaces: unknown[] }).interfaces.length, 2)

  // Settings endpoint enforces admin Bearer token on POST
  const settingsNoAuth = await worker.fetch(
    new Request('https://example.test/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ globalToken: 'abc' }),
    }),
    TEST_ENV
  )
  assert.equal(settingsNoAuth.status, 401)

  const settingsOk = await worker.fetch(
    new Request('https://example.test/api/settings', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${TEST_ENV.ADMIN_PASSWORD}`,
      },
      body: JSON.stringify({ globalToken: 'abc' }),
    }),
    TEST_ENV
  )
  assert.equal(settingsOk.status, 200)
})
