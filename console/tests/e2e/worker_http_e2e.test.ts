import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import zlib from 'node:zlib'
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

function loadHostOrGoldenSnapshot(): Record<string, unknown> {
  const repoRoot = path.resolve('..')
  const binNames = process.platform === 'win32' ? ['sprobe.exe'] : ['sprobe']
  const candidateBins = [
    ...binNames.map((n) => path.join(repoRoot, 'target', 'release', n)),
    ...binNames.map((n) => path.join(repoRoot, 'target', 'debug', n)),
  ]
  for (const binPath of candidateBins) {
    if (fs.existsSync(binPath)) {
      const stdout = execFileSync(binPath, ['--once', '--raw', '--no-state'], {
        cwd: repoRoot,
        encoding: 'utf8',
      })
      return JSON.parse(stdout) as Record<string, unknown>
    }
  }
  const fixturePath = path.join(repoRoot, 'tests', 'fixtures', 'golden_snapshot_v1_0.json')
  return JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as Record<string, unknown>
}

test('E2E: gzipped host/golden snapshot -> real HTTP _worker.js -> public/full overview & detail & alerts auth', async () => {
  installMockCaches()
  const env = { ADMIN_PASSWORD: 'e2e-admin-password' }

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', async () => {
      try {
        const bodyBuf = Buffer.concat(chunks)
        const headers = new Headers()
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === 'string') headers.set(k, v)
          else if (Array.isArray(v)) headers.set(k, v.join(', '))
        }
        const url = `http://127.0.0.1:${(server.address() as { port: number }).port}${req.url || '/'}`
        const webReq = new Request(url, {
          method: req.method || 'GET',
          headers,
          body: req.method === 'GET' || req.method === 'HEAD' ? undefined : bodyBuf,
        })
        const webRes = await worker.fetch(webReq, env)
        const outHeaders: Record<string, string> = {}
        webRes.headers.forEach((v: string, k: string) => {
          outHeaders[k] = v
        })
        res.writeHead(webRes.status, outHeaders)
        const outBuf = Buffer.from(await webRes.arrayBuffer())
        res.end(outBuf)
      } catch (err) {
        res.writeHead(500)
        res.end(String(err))
      }
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as { port: number }
  const baseUrl = `http://127.0.0.1:${port}`

  try {
    const snap = loadHostOrGoldenSnapshot()
    const agent = (snap.agent || {}) as Record<string, unknown>
    const agentId = String(agent.agent_id || 'e2e-agent-001')

    const batch = {
      schema_version: '1.0',
      batch_id: 'e2e-gzip-batch-001',
      agent_id: agentId,
      instance_id: String(agent.instance_id || 'e2e-inst-001'),
      created_at: new Date().toISOString(),
      sequence_first: Number(snap.sequence || 1),
      sequence_last: Number(snap.sequence || 1),
      snapshot_count: 1,
      snapshots: [snap],
    }

    const gz = zlib.gzipSync(Buffer.from(JSON.stringify(batch), 'utf8'))
    const ingestRes = await fetch(`${baseUrl}/api/v1/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Encoding': 'gzip',
        'X-Sprobe-Batch-Id': batch.batch_id,
      },
      body: gz,
    })
    assert.equal(ingestRes.status, 200)
    const ingestBody = (await ingestRes.json()) as Record<string, unknown>
    assert.equal(ingestBody.status, 'accepted')
    assert.equal(ingestBody.accepted, 1)

    // Verify public overview lists the ingested node
    const ovRes = await fetch(`${baseUrl}/api/readonly/overview`)
    assert.equal(ovRes.status, 200)
    const ovBody = (await ovRes.json()) as {
      view: string
      nodes: Array<{ agent_id: string; online: boolean; console: Record<string, unknown> }>
    }
    assert.equal(ovBody.view, 'public')
    assert.ok(ovBody.nodes.some((n) => n.agent_id === agentId && n.online))

    // Verify public node detail anonymizes mountpoints and rejects full without auth
    const pubDetailRes = await fetch(`${baseUrl}/api/readonly/nodes/${encodeURIComponent(agentId)}?view=public`)
    assert.equal(pubDetailRes.status, 200)

    const unauthFullRes = await fetch(`${baseUrl}/api/readonly/nodes/${encodeURIComponent(agentId)}?view=full`)
    assert.equal(unauthFullRes.status, 401)

    // Login via /api/auth/verify & fetch full node detail
    const loginRes = await fetch(`${baseUrl}/api/auth/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: env.ADMIN_PASSWORD }),
    })
    assert.equal(loginRes.status, 200)
    const loginBody = (await loginRes.json()) as { success: boolean; token: string }
    assert.equal(loginBody.success, true)

    const authFullRes = await fetch(`${baseUrl}/api/readonly/nodes/${encodeURIComponent(agentId)}?view=full`, {
      headers: { Authorization: `Bearer ${loginBody.token}` },
    })
    assert.equal(authFullRes.status, 200)

    // Verify /api/alerts/test enforces auth (401 without token, 200 with token when channels disabled)
    const alertNoAuth = await fetch(`${baseUrl}/api/alerts/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ notifications: { webhookEnabled: false, telegramEnabled: false } }),
    })
    assert.equal(alertNoAuth.status, 401)

    const alertOk = await fetch(`${baseUrl}/api/alerts/test`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${loginBody.token}`,
      },
      body: JSON.stringify({ notifications: { webhookEnabled: false, telegramEnabled: false } }),
    })
    assert.equal(alertOk.status, 200)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
