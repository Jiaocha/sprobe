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

function createMockD1() {
  const nodeState = new Map<string, { meta_json: string; snapshot_json: string; updated_at: string }>()
  const seenBatches = new Map<string, number>()
  const appSettings = new Map<string, { value_json: string; updated_at: string }>()

  return {
    nodeState,
    seenBatches,
    appSettings,
    prepare(sql: string) {
      const normalized = sql.replace(/\s+/g, ' ').trim()
      const makeStmt = (args: unknown[] = []) => ({
        bind(...nextArgs: unknown[]) {
          return makeStmt(nextArgs)
        },
        async first<T = Record<string, unknown>>() {
          if (normalized.startsWith('SELECT 1 AS ok FROM seen_batches')) {
            return (seenBatches.has(String(args[0])) ? { ok: 1 } : null) as T | null
          }
          if (normalized.startsWith('SELECT meta_json, snapshot_json FROM node_state')) {
            const row = nodeState.get(String(args[0]))
            return (row ? { meta_json: row.meta_json, snapshot_json: row.snapshot_json } : null) as T | null
          }
          if (normalized.startsWith('SELECT value_json FROM app_settings')) {
            const row = appSettings.get(String(args[0]))
            return (row ? { value_json: row.value_json } : null) as T | null
          }
          return null
        },
        async all<T = Record<string, unknown>>() {
          if (normalized.startsWith('SELECT meta_json FROM node_state')) {
            const results = Array.from(nodeState.values()).map((r) => ({ meta_json: r.meta_json }))
            return { results: results as T[] }
          }
          return { results: [] as T[] }
        },
        async run() {
          if (normalized.startsWith('INSERT OR IGNORE INTO seen_batches')) {
            const key = String(args[0])
            if (!seenBatches.has(key)) seenBatches.set(key, Number(args[1]))
          } else if (normalized.startsWith('DELETE FROM seen_batches')) {
            const cutoff = Number(args[0])
            for (const [k, ts] of seenBatches.entries()) {
              if (ts < cutoff) seenBatches.delete(k)
            }
          } else if (normalized.startsWith('INSERT INTO node_state')) {
            const [agentId, metaJson, snapJson, updatedAt] = args.map(String)
            const prev = nodeState.get(agentId)
            nodeState.set(agentId, {
              meta_json: metaJson,
              snapshot_json: snapJson !== '{}' ? snapJson : prev?.snapshot_json || '{}',
              updated_at: updatedAt,
            })
          } else if (normalized.startsWith('INSERT INTO app_settings')) {
            const [id, valueJson, updatedAt] = args.map(String)
            appSettings.set(id, { value_json: valueJson, updated_at: updatedAt })
          } else if (normalized.startsWith('DELETE FROM node_state')) {
            nodeState.delete(String(args[0]))
          }
          return { success: true }
        },
      })
      return makeStmt()
    },
  }
}

test('TC-EDG-004: D1 persistence survives cross-POP queries and preserves snapshots across heartbeats', async () => {
  const db = createMockD1()
  const d1Env = { ...TEST_ENV, DB: db }
  const snap = makeValidSnapshot(10)
  ;(snap.agent as Record<string, unknown>).agent_id = 'agent-d1-global-001'

  const ingestRes = await worker.fetch(
    new Request('https://example.test/api/v1/ingest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        schema_version: '1.0',
        batch_id: 'd1-batch-001',
        agent_id: 'agent-d1-global-001',
        instance_id: 'inst-d1',
        snapshots: [snap],
      }),
    }),
    d1Env
  )
  assert.equal(ingestRes.status, 200)
  assert.equal(db.nodeState.has('agent-d1-global-001'), true)
  assert.equal(db.seenBatches.has('agent-d1-global-001:inst-d1:d1-batch-001'), true)

  // Heartbeat updates wal_snapshots in D1 without erasing snapshot_json
  const hbRes = await worker.fetch(
    new Request('https://example.test/api/v1/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent_id: 'agent-d1-global-001', wal_snapshots: 7 }),
    }),
    d1Env
  )
  assert.equal(hbRes.status, 200)
  const stored = db.nodeState.get('agent-d1-global-001')!
  assert.ok(stored.snapshot_json.includes('agent-d1-global-001'))
  assert.equal(JSON.parse(stored.meta_json).wal_snapshots, 7)

  // Overview reads directly from D1 node_state
  const ovRes = await worker.fetch(new Request('https://example.test/api/readonly/overview'), d1Env)
  assert.equal(ovRes.status, 200)
  const initialEtag = ovRes.headers.get('ETag')
  const ovBody = (await ovRes.json()) as { nodes: Array<{ agent_id: string; display_name: string }> }
  assert.ok(ovBody.nodes.some((n) => n.agent_id === 'agent-d1-global-001'))

  // PATCH /api/readonly/nodes/:id requires admin auth & persists overrides across subsequent agent ingest pushes
  const patchUnauth = await worker.fetch(
    new Request('https://example.test/api/readonly/nodes/agent-d1-global-001', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ display_name: 'Renamed-D1-Node' }),
    }),
    d1Env
  )
  assert.equal(patchUnauth.status, 401)

  const patchAuth = await worker.fetch(
    new Request('https://example.test/api/readonly/nodes/agent-d1-global-001', {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${TEST_ENV.ADMIN_PASSWORD}`,
      },
      body: JSON.stringify({
        display_name: 'Renamed-D1-Node',
        region: 'JP-Tokyo',
        group: 'Core-JP',
        monthly_limit_gib: 2048,
      }),
    }),
    d1Env
  )
  assert.equal(patchAuth.status, 200)

  const ovAfterPatch = await worker.fetch(new Request('https://example.test/api/readonly/overview'), d1Env)
  assert.equal(ovAfterPatch.status, 200)
  assert.notEqual(ovAfterPatch.headers.get('ETag'), initialEtag)
  const ovAfterJson = (await ovAfterPatch.json()) as {
    nodes: Array<{ agent_id: string; display_name: string; labels: Record<string, string> }>
  }
  const patchedNode = ovAfterJson.nodes.find((n) => n.agent_id === 'agent-d1-global-001')
  assert.equal(patchedNode?.display_name, 'Renamed-D1-Node')
  assert.equal(patchedNode?.labels?.region, 'JP-Tokyo')

  // Subsequent agent ingest with old label must NOT overwrite console display_name override
  const snapNext = makeValidSnapshot(11)
  ;(snapNext.agent as Record<string, unknown>).agent_id = 'agent-d1-global-001'
  const ingestNext = await worker.fetch(
    new Request('https://example.test/api/v1/ingest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        schema_version: '1.0',
        batch_id: 'd1-batch-002',
        agent_id: 'agent-d1-global-001',
        instance_id: 'inst-d1',
        snapshots: [snapNext],
      }),
    }),
    d1Env
  )
  assert.equal(ingestNext.status, 200)

  const detailAfterIngest = await worker.fetch(
    new Request('https://example.test/api/readonly/nodes/agent-d1-global-001?view=public'),
    d1Env
  )
  assert.equal(detailAfterIngest.status, 200)
  const detailJson = (await detailAfterIngest.json()) as {
    snapshot: { agent: { labels: Record<string, string> }; network: { cycle_limit_bytes: number } }
  }
  assert.equal(detailJson.snapshot.agent.labels.display_name, 'Renamed-D1-Node')
  assert.equal(detailJson.snapshot.agent.labels.region, 'JP-Tokyo')
  assert.equal(detailJson.snapshot.network.cycle_limit_bytes, 2048 * 1024 * 1024 * 1024)

  // DELETE /api/readonly/nodes/:id requires admin auth & removes node from D1
  const delUnauth = await worker.fetch(
    new Request('https://example.test/api/readonly/nodes/agent-d1-global-001', { method: 'DELETE' }),
    d1Env
  )
  assert.equal(delUnauth.status, 401)

  const delAuth = await worker.fetch(
    new Request('https://example.test/api/readonly/nodes/agent-d1-global-001', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${TEST_ENV.ADMIN_PASSWORD}` },
    }),
    d1Env
  )
  assert.equal(delAuth.status, 200)
  assert.equal(db.nodeState.has('agent-d1-global-001'), false)
})

test('TC-EDG-005: worker aggregates IP, CPU cores, memory & deduplicated disk capacity with view-based masking', async () => {
  const db = createMockD1()
  const d1Env = { ...TEST_ENV, DB: db }
  const snap = makeValidSnapshot(20)
  ;(snap.agent as Record<string, unknown>).agent_id = 'agent-spec-cap-001'
  ;(snap.host as Record<string, unknown>).ip_addresses = ['10.0.0.15']
  ;(snap.filesystems as Record<string, unknown>).items = [
    {
      device: '/dev/nvme0n1p1',
      mountpoint: '/',
      fstype: 'ext4',
      read_only: false,
      total_bytes: 50_000_000_000,
      used_bytes: 20_000_000_000,
      usage_ratio: 0.4,
    },
    {
      device: '/dev/nvme0n1p1',
      mountpoint: '/var/lib/bind',
      fstype: 'ext4',
      read_only: false,
      total_bytes: 50_000_000_000,
      used_bytes: 20_000_000_000,
      usage_ratio: 0.4,
    },
    {
      device: 'overlay',
      mountpoint: '/var/lib/docker/overlay2/abc',
      fstype: 'overlay',
      read_only: false,
      total_bytes: 50_000_000_000,
      used_bytes: 20_000_000_000,
      usage_ratio: 0.4,
    },
    {
      device: 'tmpfs',
      mountpoint: '/run',
      fstype: 'tmpfs',
      read_only: false,
      total_bytes: 1_000_000_000,
      used_bytes: 100_000_000,
      usage_ratio: 0.1,
    },
    {
      device: '/dev/sda1',
      mountpoint: '/mnt/data',
      fstype: 'xfs',
      read_only: false,
      total_bytes: 100_000_000_000,
      used_bytes: 10_000_000_000,
      usage_ratio: 0.1,
    },
  ]

  const ingestRes = await worker.fetch(
    new Request('https://example.test/api/v1/ingest', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'CF-Connecting-IP': '203.0.113.42',
      },
      body: JSON.stringify({
        schema_version: '1.0',
        batch_id: 'spec-batch-001',
        agent_id: 'agent-spec-cap-001',
        instance_id: 'inst-spec',
        snapshots: [snap],
      }),
    }),
    d1Env
  )
  assert.equal(ingestRes.status, 200)

  // Public overview exposes masked IP + full capacity specs
  const pubOv = await worker.fetch(new Request('https://example.test/api/readonly/overview'), d1Env)
  assert.equal(pubOv.status, 200)
  const pubOvJson = (await pubOv.json()) as {
    nodes: Array<{ agent_id: string; console: Record<string, unknown> }>
  }
  const pubNode = pubOvJson.nodes.find((n) => n.agent_id === 'agent-spec-cap-001')!
  assert.equal(pubNode.console.ip_address, '203.0.*.*')
  assert.equal(pubNode.console.ip_masked, true)
  assert.equal(pubNode.console.host_ips, undefined)
  assert.equal(pubNode.console.cpu_logical_count, 4)
  assert.equal(pubNode.console.cpu_physical_count, 2)
  assert.equal(pubNode.console.memory_total_bytes, 8589934592)
  assert.equal(pubNode.console.memory_used_bytes, 4294967296)
  assert.equal(pubNode.console.disk_total_bytes, 150_000_000_000)
  assert.equal(pubNode.console.disk_used_bytes, 30_000_000_000)

  // Full overview exposes unmasked IP & host_ips
  const fullOv = await worker.fetch(
    new Request('https://example.test/api/readonly/overview?view=full', {
      headers: { Authorization: `Bearer ${TEST_ENV.ADMIN_PASSWORD}` },
    }),
    d1Env
  )
  assert.equal(fullOv.status, 200)
  const fullOvJson = (await fullOv.json()) as {
    nodes: Array<{ agent_id: string; console: Record<string, unknown> }>
  }
  const fullNode = fullOvJson.nodes.find((n) => n.agent_id === 'agent-spec-cap-001')!
  assert.equal(fullNode.console.ip_address, '203.0.113.42')
  assert.equal(fullNode.console.ip_masked, false)
  assert.deepEqual(fullNode.console.host_ips, ['10.0.0.15'])

  // Public detail anonymizes IP & strips host.ip_addresses; full detail restores them
  const pubDet = await worker.fetch(
    new Request('https://example.test/api/readonly/nodes/agent-spec-cap-001?view=public'),
    d1Env
  )
  const pubDetJson = (await pubDet.json()) as {
    agent_runtime: { ip_address: string | null; ip_masked: boolean }
    snapshot: { host: Record<string, unknown> }
  }
  assert.equal(pubDetJson.agent_runtime.ip_address, '203.0.*.*')
  assert.equal(pubDetJson.agent_runtime.ip_masked, true)
  assert.equal(pubDetJson.snapshot.host.ip_addresses, undefined)

  const fullDet = await worker.fetch(
    new Request('https://example.test/api/readonly/nodes/agent-spec-cap-001?view=full', {
      headers: { Authorization: `Bearer ${TEST_ENV.ADMIN_PASSWORD}` },
    }),
    d1Env
  )
  const fullDetJson = (await fullDet.json()) as {
    agent_runtime: { ip_address: string | null; ip_masked: boolean; host_ips?: string[] }
  }
  assert.equal(fullDetJson.agent_runtime.ip_address, '203.0.113.42')
  assert.equal(fullDetJson.agent_runtime.ip_masked, false)
  assert.deepEqual(fullDetJson.agent_runtime.host_ips, ['10.0.0.15'])

  // Loopback IP alone does not populate public IP
  const snapLoop = makeValidSnapshot(21)
  ;(snapLoop.agent as Record<string, unknown>).agent_id = 'agent-loopback-001'
  await worker.fetch(
    new Request('https://example.test/api/v1/ingest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '127.0.0.1' },
      body: JSON.stringify({
        schema_version: '1.0',
        batch_id: 'loop-batch-001',
        agent_id: 'agent-loopback-001',
        instance_id: 'inst-loop',
        snapshots: [snapLoop],
      }),
    }),
    d1Env
  )
  const loopOv = await worker.fetch(new Request('https://example.test/api/readonly/overview'), d1Env)
  const loopOvJson = (await loopOv.json()) as {
    nodes: Array<{ agent_id: string; console: Record<string, unknown> }>
  }
  const loopNode = loopOvJson.nodes.find((n) => n.agent_id === 'agent-loopback-001')!
  assert.equal(loopNode.console.ip_address, null)
  assert.equal(loopNode.console.ip_masked, false)
})

test('TC-EDG-006: admin password change rotates session tokens and GET /api/settings strips guest secrets', async () => {
  const db = createMockD1()
  const d1Env = { ...TEST_ENV, DB: db }

  // 1. Admin saves full settings including secret tokens & guestPolicy
  const saveRes = await worker.fetch(
    new Request('https://example.test/api/settings', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${TEST_ENV.ADMIN_PASSWORD}`,
      },
      body: JSON.stringify({
        siteTitle: 'Public Safe Title',
        siteSubtitle: 'Safe Subtitle',
        defaultView: 'table',
        refreshInterval: 10,
        serverEndpoint: 'https://sprobe-console.pages.dev/api/v1/ingest',
        globalToken: 'super-secret-ingest-token',
        alertThresholds: { cpuRatio: 90, memRatio: 95, diskRatio: 90, trafficRatio: 80 },
        notifications: {
          telegramEnabled: true,
          telegramBotToken: '123456:secret-tg-token',
          telegramChatId: '998877',
          webhookEnabled: true,
          webhookUrl: 'https://hooks.example.test/secret',
        },
        guestPolicy: { hideNodeIp: true, hideInternalMetrics: true, hideOfflineNodes: true },
      }),
    }),
    d1Env
  )
  assert.equal(saveRes.status, 200)

  // 2. Guest GET /api/settings only sees public display fields & guestPolicy, zero secrets
  const guestSettingsRes = await worker.fetch(new Request('https://example.test/api/settings'), d1Env)
  assert.equal(guestSettingsRes.status, 200)
  const guestSettings = (await guestSettingsRes.json()) as Record<string, unknown>
  assert.equal(guestSettings.siteTitle, 'Public Safe Title')
  assert.equal(guestSettings.globalToken, undefined)
  assert.equal(guestSettings.serverEndpoint, undefined)
  assert.equal(guestSettings.notifications, undefined)
  assert.equal(guestSettings.alertThresholds, undefined)
  assert.deepEqual(guestSettings.guestPolicy, {
    hideNodeIp: true,
    hideInternalMetrics: true,
    hideOfflineNodes: true,
  })
  assert.equal(guestSettings.passwordCustomized, false)

  // 3. Authenticated GET /api/settings preserves full config
  const adminSettingsRes = await worker.fetch(
    new Request('https://example.test/api/settings', {
      headers: { Authorization: `Bearer ${TEST_ENV.ADMIN_PASSWORD}` },
    }),
    d1Env
  )
  assert.equal(adminSettingsRes.status, 200)
  const adminSettings = (await adminSettingsRes.json()) as {
    globalToken: string
    notifications: { telegramBotToken: string }
  }
  assert.equal(adminSettings.globalToken, 'super-secret-ingest-token')
  assert.equal(adminSettings.notifications.telegramBotToken, '123456:secret-tg-token')

  // 4. Reject password change with wrong current password or too-short new password
  const badLen = await worker.fetch(
    new Request('https://example.test/api/auth/password', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${TEST_ENV.ADMIN_PASSWORD}`,
      },
      body: JSON.stringify({ current_password: TEST_ENV.ADMIN_PASSWORD, new_password: '123' }),
    }),
    d1Env
  )
  assert.equal(badLen.status, 422)

  const badCurrent = await worker.fetch(
    new Request('https://example.test/api/auth/password', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${TEST_ENV.ADMIN_PASSWORD}`,
      },
      body: JSON.stringify({ current_password: 'wrong-pass', new_password: 'new-strong-password' }),
    }),
    d1Env
  )
  assert.equal(badCurrent.status, 401)

  // 5. Successful password change stores PBKDF2 hash in D1 and rotates session token
  const changeOk = await worker.fetch(
    new Request('https://example.test/api/auth/password', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${TEST_ENV.ADMIN_PASSWORD}`,
      },
      body: JSON.stringify({
        current_password: TEST_ENV.ADMIN_PASSWORD,
        new_password: 'new-strong-password',
      }),
    }),
    d1Env
  )
  assert.equal(changeOk.status, 200)
  const changeJson = (await changeOk.json()) as { success: boolean; token: string; password_customized: boolean }
  assert.equal(changeJson.success, true)
  assert.equal(changeJson.password_customized, true)
  assert.ok(changeJson.token.startsWith('sp1.'))
  assert.ok(db.appSettings.has('admin_auth'))

  // 6. Old default password & old bearer token are rejected; new password + rotated session token work
  const oldVerify = await worker.fetch(
    new Request('https://example.test/api/auth/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: TEST_ENV.ADMIN_PASSWORD }),
    }),
    d1Env
  )
  assert.equal(oldVerify.status, 401)

  const oldBearer = await worker.fetch(
    new Request('https://example.test/api/readonly/overview?view=full', {
      headers: { Authorization: `Bearer ${TEST_ENV.ADMIN_PASSWORD}` },
    }),
    d1Env
  )
  assert.equal(oldBearer.status, 401)

  const newSessionOv = await worker.fetch(
    new Request('https://example.test/api/readonly/overview?view=full', {
      headers: { Authorization: `Bearer ${changeJson.token}` },
    }),
    d1Env
  )
  assert.equal(newSessionOv.status, 200)

  const newVerify = await worker.fetch(
    new Request('https://example.test/api/auth/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'new-strong-password' }),
    }),
    d1Env
  )
  assert.equal(newVerify.status, 200)
  const newVerifyJson = (await newVerify.json()) as {
    success: boolean
    token: string
    allow_default_hint: boolean
  }
  assert.equal(newVerifyJson.success, true)
  assert.equal(newVerifyJson.allow_default_hint, false)
  assert.ok(newVerifyJson.token.startsWith('sp1.'))

  const statusRes = await worker.fetch(new Request('https://example.test/api/auth/status'), d1Env)
  const statusJson = (await statusRes.json()) as { password_customized: boolean; allow_default_hint: boolean }
  assert.equal(statusJson.password_customized, true)
  assert.equal(statusJson.allow_default_hint, false)
})
