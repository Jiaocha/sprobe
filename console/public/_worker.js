// Sprobe 边缘端唯一授权后端服务 - 零 KV 配额消耗保护模式 (Zero-KV-Write Guard)
// 优先通过 Cloudflare 免费 D1 (env.DB) 实现全球跨 POP 持久同步，无 DB 绑定时回退 Cache API 与边缘热内存。
// 全链路 0 Workers KV 读写，永久免疫 KV 429 配额耗尽。

const ZERO_KV_MODE = true
const SCHEMA_VERSION = '1.0'
const MAX_BODY_BYTES = 4 * 1024 * 1024
const MAX_SNAPSHOTS = 100
const ONLINE_WINDOW_MS = 90_000
const PUBLIC_LABEL_KEYS = ['env', 'role', 'region', 'display_name']
const FORBIDDEN_CPU_KEYS = ['usage_ratio', 'idle_ratio', 'iowait_ratio', 'steal_ratio', 'iowait_seconds_total']
const FORBIDDEN_INTERFACE_KEYS = ['errors', 'dropped', 'rx_bytes', 'tx_bytes', 'rx', 'tx']
const FORBIDDEN_HEALTH_KEYS = ['push_auth_failed', 'pushAuthFailed']

const inMemoryNodesMeta = new Map()
const inMemorySnapshots = new Map()
const knownNodeIdsSet = new Set()
const seenBatchIds = new Set()
const lastAlertSentMap = new Map()
let cachedSettings = null
let cachedAdminAuth = null

const ADMIN_PBKDF2_ITERATIONS = 20_000

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, Authorization, Content-Encoding, X-Sprobe-Schema-Version, X-Sprobe-Batch-Id, X-Sprobe-Agent-Id, X-Sprobe-Instance-Id',
}

function jsonRes(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json', ...extraHeaders },
  })
}

function errorRes(status, code, message, retryable = false) {
  return jsonRes(
    {
      error: {
        code,
        message,
        retryable,
        request_id: `edge_${Date.now().toString(36)}`,
        server_time: new Date().toISOString(),
      },
    },
    status
  )
}

function getExpectedAdminPassword(env) {
  return (env && env.ADMIN_PASSWORD) || 'sprobe2026'
}

function toHex(buf) {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

function fromHex(hex) {
  const clean = String(hex || '').trim()
  if (!clean || clean.length % 2 !== 0) return new Uint8Array(0)
  const bytes = new Uint8Array(clean.length / 2)
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  }
  return bytes
}

function constantTimeEqual(a, b) {
  const sa = String(a ?? '')
  const sb = String(b ?? '')
  if (sa.length !== sb.length) return false
  let diff = 0
  for (let i = 0; i < sa.length; i += 1) {
    diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i)
  }
  return diff === 0
}

async function derivePasswordHash(password, saltHex, iterations = ADMIN_PBKDF2_ITERATIONS) {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  )
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: fromHex(saltHex),
      iterations,
      hash: 'SHA-256',
    },
    keyMaterial,
    256
  )
  return toHex(bits)
}

async function signAdminSessionToken(tokenSecretHex) {
  const issuedAt = Date.now().toString(36)
  const nonce = toHex(crypto.getRandomValues(new Uint8Array(8)))
  const payload = `sp1.${issuedAt}.${nonce}`
  const key = await crypto.subtle.importKey(
    'raw',
    fromHex(tokenSecretHex),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload))
  return `${payload}.${toHex(sig)}`
}

async function verifyAdminSessionToken(token, tokenSecretHex) {
  if (!token || !tokenSecretHex) return false
  const parts = String(token).split('.')
  if (parts.length !== 4 || parts[0] !== 'sp1') return false
  const payload = `${parts[0]}.${parts[1]}.${parts[2]}`
  const secretBytes = fromHex(tokenSecretHex)
  if (secretBytes.length === 0) return false
  const key = await crypto.subtle.importKey(
    'raw',
    secretBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
  const expectedSig = toHex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload)))
  return constantTimeEqual(parts[3], expectedSig)
}

async function verifyPasswordMatch(inputPassword, env, adminAuth) {
  if (typeof inputPassword !== 'string') return false
  const trimmed = inputPassword.trim()
  if (!trimmed) return false
  if (adminAuth && adminAuth.password_hash && adminAuth.salt) {
    const derived = await derivePasswordHash(
      trimmed,
      adminAuth.salt,
      adminAuth.iterations || ADMIN_PBKDF2_ITERATIONS
    )
    return constantTimeEqual(derived, adminAuth.password_hash)
  }
  return constantTimeEqual(trimmed, getExpectedAdminPassword(env))
}

async function isAuthorizedAdmin(req, env, request, cache) {
  const authHeader = req.headers.get('Authorization') || ''
  if (!authHeader.startsWith('Bearer ')) return false
  const token = authHeader.slice(7).trim()
  if (!token) return false
  if (env && env.ADMIN_TOKEN && constantTimeEqual(token, env.ADMIN_TOKEN)) return true
  if (env && env.READONLY_TOKEN && constantTimeEqual(token, env.READONLY_TOKEN)) return true
  const adminAuth = await loadAdminAuth(env, request || req, cache)
  if (adminAuth && adminAuth.password_hash && adminAuth.token_secret) {
    return verifyAdminSessionToken(token, adminAuth.token_secret)
  }
  return constantTimeEqual(token, getExpectedAdminPassword(env))
}

function filterLabels(labels, view) {
  const src = labels && typeof labels === 'object' ? labels : {}
  if (view === 'full') return src
  const out = {}
  for (const key of PUBLIC_LABEL_KEYS) {
    if (Object.prototype.hasOwnProperty.call(src, key)) {
      out[key] = src[key]
    }
  }
  return out
}

function displayNameFor(agentId, labels, hostname, view) {
  if (labels && typeof labels.display_name === 'string' && labels.display_name.trim()) {
    return labels.display_name.trim()
  }
  if (view === 'full' && hostname) return hostname
  const compact = String(agentId || '').replace(/-/g, '')
  return `node-${compact.slice(0, 8)}`
}

function applyConsoleOverridesToMeta(meta, overrides) {
  if (!meta || !overrides || typeof overrides !== 'object') return meta
  const nextLabels = { ...(meta.labels || {}) }
  if (typeof overrides.display_name === 'string' && overrides.display_name.trim()) {
    nextLabels.display_name = overrides.display_name.trim()
  }
  if (typeof overrides.region === 'string' && overrides.region.trim()) {
    nextLabels.region = overrides.region.trim()
  }
  if (typeof overrides.group === 'string' && overrides.group.trim()) {
    nextLabels.group = overrides.group.trim()
  }
  meta.labels = nextLabels
  if (typeof overrides.hostname === 'string' && overrides.hostname.trim()) {
    meta.hostname = overrides.hostname.trim()
  }
  if (typeof overrides.os === 'string' && overrides.os.trim()) {
    meta.os = overrides.os.trim()
  }
  if (typeof overrides.arch === 'string' && overrides.arch.trim()) {
    meta.arch = overrides.arch.trim()
  }
  if (typeof overrides.cycle_limit_bytes === 'number' && Number.isFinite(overrides.cycle_limit_bytes) && overrides.cycle_limit_bytes >= 0) {
    meta.cycle_limit_bytes = overrides.cycle_limit_bytes
    if (typeof meta.cycle_outbound_bytes === 'number') {
      meta.cycle_outbound_ratio =
        overrides.cycle_limit_bytes > 0 ? meta.cycle_outbound_bytes / overrides.cycle_limit_bytes : 0
    }
  }
  meta.console_overrides = overrides
  return meta
}

function applyConsoleOverridesToSnapshot(snapshot, overrides) {
  if (!snapshot || !overrides || typeof overrides !== 'object') return snapshot
  const nextLabels = { ...(snapshot.agent?.labels || {}) }
  if (typeof overrides.display_name === 'string' && overrides.display_name.trim()) {
    nextLabels.display_name = overrides.display_name.trim()
  }
  if (typeof overrides.region === 'string' && overrides.region.trim()) {
    nextLabels.region = overrides.region.trim()
  }
  if (typeof overrides.group === 'string' && overrides.group.trim()) {
    nextLabels.group = overrides.group.trim()
  }
  const nextAgent = {
    ...(snapshot.agent || {}),
    labels: nextLabels,
    ...(typeof overrides.hostname === 'string' && overrides.hostname.trim()
      ? { hostname: overrides.hostname.trim() }
      : {}),
    ...(typeof overrides.os === 'string' && overrides.os.trim() ? { os: overrides.os.trim() } : {}),
    ...(typeof overrides.arch === 'string' && overrides.arch.trim() ? { arch: overrides.arch.trim() } : {}),
  }
  const nextHost = {
    ...(snapshot.host || {}),
    ...(typeof overrides.hostname === 'string' && overrides.hostname.trim()
      ? { hostname: overrides.hostname.trim() }
      : {}),
  }
  const nextNetwork = { ...(snapshot.network || {}) }
  if (
    typeof overrides.cycle_limit_bytes === 'number' &&
    Number.isFinite(overrides.cycle_limit_bytes) &&
    overrides.cycle_limit_bytes >= 0
  ) {
    nextNetwork.cycle_limit_bytes = overrides.cycle_limit_bytes
    if (typeof nextNetwork.cycle_outbound_bytes === 'number') {
      nextNetwork.cycle_outbound_ratio =
        overrides.cycle_limit_bytes > 0 ? nextNetwork.cycle_outbound_bytes / overrides.cycle_limit_bytes : 0
    }
  }
  return {
    ...snapshot,
    agent: nextAgent,
    host: nextHost,
    network: nextNetwork,
  }
}

function physicalThroughput(snapshot) {
  const interfaces = snapshot?.network?.interfaces || []
  let rx = 0
  let tx = 0
  let count = 0
  let hasRx = false
  let hasTx = false
  for (const iface of interfaces) {
    if (!iface || iface.class !== 'physical' || iface.master) continue
    count += 1
    if (typeof iface.receive_bytes_per_second === 'number') {
      rx += iface.receive_bytes_per_second
      hasRx = true
    }
    if (typeof iface.transmit_bytes_per_second === 'number') {
      tx += iface.transmit_bytes_per_second
      hasTx = true
    }
  }
  return {
    receive: count > 0 && hasRx ? rx : null,
    transmit: count > 0 && hasTx ? tx : null,
    interfaceCount: count,
  }
}

function maxFilesystemUsage(snapshot) {
  const items = snapshot?.filesystems?.items || []
  let max = null
  for (const item of items) {
    if (typeof item?.usage_ratio === 'number') {
      max = max === null ? item.usage_ratio : Math.max(max, item.usage_ratio)
    }
  }
  return max
}

const IGNORED_DISK_FSTYPES = new Set([
  'tmpfs',
  'devtmpfs',
  'overlay',
  'squashfs',
  'proc',
  'sysfs',
  'cgroup',
  'cgroup2',
  'pstore',
  'bpf',
  'autofs',
  'mqueue',
  'hugetlbfs',
  'debugfs',
  'tracefs',
  'fusectl',
  'configfs',
  'ramfs',
  'binfmt_misc',
  'securityfs',
  'efivarfs',
  'nfs',
  'nfs4',
  'cifs',
  'smbfs',
  'fuse.lxcfs',
  'iso9660',
  'udf',
])

function aggregateFilesystemCapacity(snapshot) {
  const items = snapshot?.filesystems?.items || []
  if (!Array.isArray(items) || items.length === 0) {
    return { totalBytes: null, usedBytes: null }
  }
  const byVolume = new Map()
  for (const item of items) {
    if (!item || item.read_only) continue
    if (typeof item.total_bytes !== 'number' || !Number.isFinite(item.total_bytes) || item.total_bytes <= 0) {
      continue
    }
    const fstype = String(item.fstype || '').toLowerCase()
    if (IGNORED_DISK_FSTYPES.has(fstype)) continue
    const key = String(item.volume_id || item.device || item.mountpoint || '').trim()
    if (!key) continue
    const prev = byVolume.get(key)
    if (!prev || item.mountpoint === '/' || (prev.mountpoint !== '/' && item.total_bytes > prev.total_bytes)) {
      byVolume.set(key, item)
    }
  }

  let selected = Array.from(byVolume.values())
  if (selected.length === 0) {
    // 容器根挂载兜底（如仅存 overlay/单个大分区）
    let largest = null
    for (const item of items) {
      const fstype = String(item?.fstype || '').toLowerCase()
      if (!item || fstype === 'tmpfs' || fstype === 'devtmpfs') continue
      if (typeof item.total_bytes === 'number' && item.total_bytes > 0) {
        if (!largest || item.total_bytes > largest.total_bytes) {
          largest = item
        }
      }
    }
    if (largest) selected = [largest]
  }

  if (selected.length === 0) {
    return { totalBytes: null, usedBytes: null }
  }
  let totalBytes = 0
  let usedBytes = 0
  for (const item of selected) {
    totalBytes += item.total_bytes
    if (typeof item.used_bytes === 'number' && Number.isFinite(item.used_bytes) && item.used_bytes >= 0) {
      usedBytes += item.used_bytes
    }
  }
  return totalBytes > 0 ? { totalBytes, usedBytes } : { totalBytes: null, usedBytes: null }
}

function normalizeIpCandidate(raw) {
  if (typeof raw !== 'string') return null
  let ip = raw.trim()
  if (!ip) return null
  if (ip.startsWith('[') && ip.includes(']')) {
    ip = ip.slice(1, ip.indexOf(']'))
  }
  if (ip.toLowerCase().startsWith('::ffff:')) {
    ip = ip.slice(7)
  }
  if (
    ip === '127.0.0.1' ||
    ip === '::1' ||
    ip === '0.0.0.0' ||
    ip.toLowerCase() === 'localhost'
  ) {
    return null
  }
  return ip
}

function extractRequestClientIp(request) {
  if (!request?.headers) return null
  const cfIp = normalizeIpCandidate(request.headers.get('CF-Connecting-IP'))
  if (cfIp) return cfIp
  const xff = request.headers.get('X-Forwarded-For')
  if (typeof xff === 'string' && xff.length > 0) {
    return normalizeIpCandidate(xff.split(',')[0])
  }
  return null
}

function isPrivateOrReservedIp(ip) {
  if (!ip) return true
  if (ip.includes('.') && !ip.includes(':')) {
    const p = ip.split('.').map(Number)
    if (p.length !== 4 || p.some(Number.isNaN)) return true
    if (p[0] === 10) return true
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true
    if (p[0] === 192 && p[1] === 168) return true
    if (p[0] === 169 && p[1] === 254) return true
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true
    if (p[0] === 127 || p[0] === 0) return true
    return false
  }
  const low = ip.toLowerCase()
  return low.startsWith('fc') || low.startsWith('fd') || low.startsWith('fe80:') || low === '::1'
}

function resolveNodeIp(meta, snapshot, fallbackIp = null) {
  const hostIps = [
    ...(Array.isArray(snapshot?.host?.ip_addresses) ? snapshot.host.ip_addresses : []),
    ...(Array.isArray(meta?.host_ips) ? meta.host_ips : []),
  ]
    .map(normalizeIpCandidate)
    .filter(Boolean)
  const publicHostIp = hostIps.find((ip) => !isPrivateOrReservedIp(ip)) || null
  const anyHostIp = hostIps[0] || null

  const candidates = [
    meta?.console_overrides?.ip_address,
    meta?.labels?.public_ip,
    meta?.labels?.ipv4,
    meta?.labels?.ip,
    publicHostIp,
    meta?.observed_ip,
    fallbackIp,
    anyHostIp,
  ]
  for (const c of candidates) {
    const ip = normalizeIpCandidate(c)
    if (ip) return ip
  }
  return null
}

function maskIpAddress(ip) {
  const clean = normalizeIpCandidate(ip)
  if (!clean) return null
  if (clean.includes('.') && !clean.includes(':')) {
    const parts = clean.split('.')
    if (parts.length === 4) {
      return `${parts[0]}.${parts[1]}.*.*`
    }
  }
  if (clean.includes(':')) {
    const groups = clean.split(':').filter((g) => g.length > 0)
    if (groups.length >= 2) {
      return `${groups[0]}:${groups[1]}::*`
    }
    return `${groups[0] || '::'}::*`
  }
  return null
}

function formatIpForView(rawIp, view) {
  const clean = normalizeIpCandidate(rawIp)
  if (!clean) {
    return { ip_address: null, ip_masked: false }
  }
  if (view === 'full') {
    return { ip_address: clean, ip_masked: false }
  }
  return { ip_address: maskIpAddress(clean), ip_masked: true }
}

function isOnline(meta, nowMs) {
  const stamps = [meta.last_push_at, meta.last_heartbeat_at]
    .filter((v) => typeof v === 'string' && v.length > 0)
    .map((v) => Date.parse(v))
    .filter((v) => !Number.isNaN(v))
  if (stamps.length === 0) return false
  return nowMs - Math.max(...stamps) <= ONLINE_WINDOW_MS
}

function alertFlagsOf(snapshot) {
  const checks = snapshot?.health?.checks || []
  let cpu_high = false
  let memory_high = false
  let disk_high = false
  for (const c of checks) {
    if (!c || c.status === 'ok') continue
    const id = String(c.id || '')
    if (id === 'cpu_saturation') cpu_high = true
    else if (id === 'memory_pressure') memory_high = true
    else if (id === 'disk_space' || id.startsWith('disk_space:')) disk_high = true
  }
  return { cpu_high, memory_high, disk_high }
}

function findForbiddenShorthand(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return '快照非对象'
  if (snapshot.cpu) {
    for (const k of FORBIDDEN_CPU_KEYS) {
      if (Object.prototype.hasOwnProperty.call(snapshot.cpu, k)) {
        return `cpu.${k} 为禁止简写路径，请使用 cpu.total.${k}`
      }
    }
  }
  const ifaces = snapshot.network?.interfaces
  if (Array.isArray(ifaces)) {
    for (let i = 0; i < ifaces.length; i += 1) {
      const iface = ifaces[i]
      if (!iface || typeof iface !== 'object') continue
      for (const k of FORBIDDEN_INTERFACE_KEYS) {
        if (Object.prototype.hasOwnProperty.call(iface, k)) {
          return `network.interfaces[${i}].${k} 为禁止简写路径`
        }
      }
    }
  }
  if (snapshot.health) {
    for (const k of FORBIDDEN_HEALTH_KEYS) {
      if (Object.prototype.hasOwnProperty.call(snapshot.health, k)) {
        return `health.${k} 不是契约字段，请写入 health.checks[]`
      }
    }
  }
  return null
}

function pickMeta(sec) {
  if (!sec || typeof sec !== 'object') return {}
  return {
    status: sec.status,
    quality: sec.quality,
    sampled_at: sec.sampled_at,
    age_seconds: sec.age_seconds,
    errors: Array.isArray(sec.errors) ? sec.errors : [],
  }
}

function publicSnapshotProjection(snapshot) {
  const netAgg = physicalThroughput(snapshot)
  return {
    schema_version: snapshot.schema_version || SCHEMA_VERSION,
    snapshot_id: snapshot.snapshot_id,
    sequence: snapshot.sequence,
    collected_at: snapshot.collected_at,
    agent: {
      agent_id: snapshot.agent?.agent_id,
      os: snapshot.agent?.os,
      arch: snapshot.agent?.arch,
      labels: filterLabels(snapshot.agent?.labels || {}, 'public'),
    },
    host: {
      os_name: snapshot.host?.os_name || null,
      architecture: snapshot.host?.architecture || null,
    },
    collection: snapshot.collection,
    cpu: {
      ...pickMeta(snapshot.cpu),
      logical_count: snapshot.cpu?.logical_count ?? null,
      physical_count: snapshot.cpu?.physical_count ?? null,
      total: snapshot.cpu?.total ?? null,
      cores: [],
    },
    memory: snapshot.memory,
    filesystems: {
      ...pickMeta(snapshot.filesystems),
      truncated: Boolean(snapshot.filesystems?.truncated),
      items: (snapshot.filesystems?.items || []).map((fs, idx) => ({
        device: `fs-${idx + 1}`,
        volume_id: null,
        mountpoint: `volume-${idx + 1}`,
        mountpoints: [],
        fstype: fs.fstype,
        read_only: fs.read_only,
        total_bytes: fs.total_bytes,
        used_bytes: fs.used_bytes,
        free_bytes: fs.free_bytes,
        available_bytes: fs.available_bytes,
        reserved_bytes: fs.reserved_bytes,
        usage_ratio: fs.usage_ratio,
        inodes_total: fs.inodes_total,
        inodes_used: fs.inodes_used,
        inodes_free: fs.inodes_free,
        inodes_usage_ratio: fs.inodes_usage_ratio,
        stale: fs.stale,
        quality: fs.quality,
      })),
    },
    disks: {
      ...pickMeta(snapshot.disks),
      truncated: false,
      items: [],
    },
    network: {
      ...pickMeta(snapshot.network),
      truncated: false,
      interfaces: [],
      cycle_outbound_bytes: snapshot.network?.cycle_outbound_bytes ?? null,
      cycle_limit_bytes: snapshot.network?.cycle_limit_bytes ?? null,
      cycle_outbound_ratio: snapshot.network?.cycle_outbound_ratio ?? null,
      ...(snapshot.network?.latency ? { latency: snapshot.network.latency } : {}),
      physical_throughput: netAgg,
    },
    load: snapshot.load,
    processes: {
      ...pickMeta(snapshot.processes),
      visibility: 'public',
      count: snapshot.processes?.count ?? 0,
      running_count: snapshot.processes?.running_count ?? 0,
      sleeping_count: snapshot.processes?.sleeping_count ?? 0,
      blocked_count: snapshot.processes?.blocked_count ?? 0,
      zombie_count: snapshot.processes?.zombie_count ?? 0,
      thread_count: snapshot.processes?.thread_count ?? 0,
      truncated: false,
      top: [],
      watch: [],
    },
    uptime: snapshot.uptime,
    health: snapshot.health,
    events: [],
  }
}

async function hasSeenBatch(env, idemKey) {
  if (seenBatchIds.has(idemKey)) return true
  if (env && env.DB) {
    try {
      const row = await env.DB.prepare('SELECT 1 AS ok FROM seen_batches WHERE idem_key = ? LIMIT 1')
        .bind(idemKey)
        .first()
      if (row) {
        seenBatchIds.add(idemKey)
        return true
      }
    } catch (_) {}
  }
  return false
}

async function markBatchSeen(env, idemKey) {
  if (seenBatchIds.size > 500) {
    const oldest = seenBatchIds.values().next().value
    seenBatchIds.delete(oldest)
  }
  seenBatchIds.add(idemKey)
  if (env && env.DB) {
    try {
      const now = Date.now()
      await env.DB.prepare('INSERT OR IGNORE INTO seen_batches (idem_key, created_at) VALUES (?, ?)')
        .bind(idemKey, now)
        .run()
      if (now % 50 === 0) {
        await env.DB.prepare('DELETE FROM seen_batches WHERE created_at < ?')
          .bind(now - 24 * 3600 * 1000)
          .run()
      }
    } catch (_) {}
  }
}

async function loadNodeRecord(env, request, cache, agentId) {
  if (env && env.DB) {
    try {
      const row = await env.DB.prepare(
        'SELECT meta_json, snapshot_json FROM node_state WHERE agent_id = ? LIMIT 1'
      )
        .bind(agentId)
        .first()
      if (row) {
        const meta = row.meta_json ? JSON.parse(row.meta_json) : null
        const snap = row.snapshot_json ? JSON.parse(row.snapshot_json) : null
        const validSnap = snap && snap.schema_version ? snap : null
        if (meta) inMemoryNodesMeta.set(agentId, meta)
        if (validSnap) inMemorySnapshots.set(agentId, validSnap)
        knownNodeIdsSet.add(agentId)
        return { meta, snapshot: validSnap }
      }
    } catch (_) {}
  }

  let meta = inMemoryNodesMeta.get(agentId) || null
  let snapshot = inMemorySnapshots.get(agentId) || null

  if (!meta) {
    try {
      const metaCacheUrl = new URL(`/api/_cache/meta/${agentId}`, request.url)
      const cached = await cache.match(metaCacheUrl.toString())
      if (cached) meta = await cached.json()
    } catch (_) {}
  }
  if (!snapshot) {
    try {
      const singleCacheUrl = new URL(`/api/_cache/snapshot/${agentId}`, request.url)
      const cached = await cache.match(singleCacheUrl.toString())
      if (cached) snapshot = await cached.json()
    } catch (_) {}
  }
  return { meta, snapshot }
}

async function saveNodeRecord(env, request, cache, agentId, meta, snapshot) {
  inMemoryNodesMeta.set(agentId, meta)
  if (snapshot) {
    inMemorySnapshots.set(agentId, snapshot)
  }
  knownNodeIdsSet.add(agentId)

  if (env && env.DB) {
    try {
      const nowIso = new Date().toISOString()
      const snapStr = JSON.stringify(snapshot || {})
      await env.DB.prepare(
        'INSERT INTO node_state (agent_id, meta_json, snapshot_json, updated_at) VALUES (?, ?, ?, ?) ' +
          'ON CONFLICT(agent_id) DO UPDATE SET meta_json = excluded.meta_json, ' +
          'snapshot_json = CASE WHEN excluded.snapshot_json != \'{}\' THEN excluded.snapshot_json ELSE node_state.snapshot_json END, ' +
          'updated_at = excluded.updated_at'
      )
        .bind(agentId, JSON.stringify(meta), snapStr, nowIso)
        .run()
    } catch (_) {}
  }

  try {
    if (snapshot) {
      const singleCacheUrl = new URL(`/api/_cache/snapshot/${agentId}`, request.url)
      await cache.put(
        singleCacheUrl.toString(),
        new Response(JSON.stringify(snapshot), {
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' },
        })
      )
    }
    const metaCacheUrl = new URL(`/api/_cache/meta/${agentId}`, request.url)
    await cache.put(
      metaCacheUrl.toString(),
      new Response(JSON.stringify(meta), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' },
      })
    )
    const idsCacheUrl = new URL('/api/_cache/ids', request.url)
    await cache.put(
      idsCacheUrl.toString(),
      new Response(JSON.stringify(Array.from(knownNodeIdsSet)), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' },
      })
    )
  } catch (_) {}
}

async function deleteNodeRecord(env, request, cache, agentId) {
  inMemoryNodesMeta.delete(agentId)
  inMemorySnapshots.delete(agentId)
  knownNodeIdsSet.delete(agentId)

  if (env && env.DB) {
    try {
      await env.DB.prepare('DELETE FROM node_state WHERE agent_id = ?').bind(agentId).run()
    } catch (_) {}
  }

  try {
    const metaCacheUrl = new URL(`/api/_cache/meta/${agentId}`, request.url)
    const snapCacheUrl = new URL(`/api/_cache/snapshot/${agentId}`, request.url)
    if (typeof cache.delete === 'function') {
      await cache.delete(metaCacheUrl.toString())
      await cache.delete(snapCacheUrl.toString())
    }
    const idsCacheUrl = new URL('/api/_cache/ids', request.url)
    await cache.put(
      idsCacheUrl.toString(),
      new Response(JSON.stringify(Array.from(knownNodeIdsSet)), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' },
      })
    )
  } catch (_) {}
}

async function listAllMeta(env, request, cache) {
  if (env && env.DB) {
    try {
      const res = await env.DB.prepare('SELECT meta_json FROM node_state').all()
      const list = []
      for (const row of res?.results || []) {
        if (row?.meta_json) {
          const parsed = JSON.parse(row.meta_json)
          list.push(parsed)
          if (parsed?.agent_id) {
            inMemoryNodesMeta.set(parsed.agent_id, parsed)
            knownNodeIdsSet.add(parsed.agent_id)
          }
        }
      }
      return list
    } catch (_) {}
  }

  if (inMemoryNodesMeta.size > 0) {
    return Array.from(inMemoryNodesMeta.values())
  }
  const metaList = []
  try {
    const idsCacheUrl = new URL('/api/_cache/ids', request.url)
    const cachedIdsResp = await cache.match(idsCacheUrl.toString())
    const ids = cachedIdsResp ? await cachedIdsResp.json() : Array.from(knownNodeIdsSet)
    for (const id of ids) {
      const metaCacheUrl = new URL(`/api/_cache/meta/${id}`, request.url)
      const cached = await cache.match(metaCacheUrl.toString())
      if (cached) metaList.push(await cached.json())
    }
  } catch (_) {}
  return metaList
}

async function loadAdminAuth(env, request, cache) {
  if (env && env.DB) {
    try {
      const row = await env.DB.prepare('SELECT value_json FROM app_settings WHERE id = ? LIMIT 1')
        .bind('admin_auth')
        .first()
      if (row?.value_json) {
        cachedAdminAuth = JSON.parse(row.value_json)
        return cachedAdminAuth
      }
      cachedAdminAuth = null
      return null
    } catch (_) {}
  }
  if (cachedAdminAuth) return cachedAdminAuth
  if (cache && request) {
    try {
      const authCacheUrl = new URL('/api/_cache/admin_auth', request.url)
      const cached = await cache.match(authCacheUrl.toString())
      if (cached) {
        cachedAdminAuth = await cached.json()
        return cachedAdminAuth
      }
    } catch (_) {}
  }
  return null
}

async function saveAdminAuth(env, request, cache, nextAuth) {
  cachedAdminAuth = nextAuth
  if (env && env.DB) {
    try {
      const nowIso = new Date().toISOString()
      await env.DB.prepare(
        'INSERT INTO app_settings (id, value_json, updated_at) VALUES (?, ?, ?) ' +
          'ON CONFLICT(id) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at'
      )
        .bind('admin_auth', JSON.stringify(nextAuth), nowIso)
        .run()
    } catch (_) {}
  }
  if (cache && request) {
    try {
      const authCacheUrl = new URL('/api/_cache/admin_auth', request.url)
      await cache.put(
        authCacheUrl.toString(),
        new Response(JSON.stringify(nextAuth), {
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=2592000' },
        })
      )
    } catch (_) {}
  }
}

function sanitizeSettingsForGuest(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const gp = src.guestPolicy && typeof src.guestPolicy === 'object' ? src.guestPolicy : {}
  return {
    ...(typeof src.siteTitle === 'string' ? { siteTitle: src.siteTitle } : {}),
    ...(typeof src.siteSubtitle === 'string' ? { siteSubtitle: src.siteSubtitle } : {}),
    ...(src.defaultView === 'cards' || src.defaultView === 'table' ? { defaultView: src.defaultView } : {}),
    ...(typeof src.refreshInterval === 'number' ? { refreshInterval: src.refreshInterval } : {}),
    guestPolicy: {
      hideNodeIp: Boolean(gp.hideNodeIp),
      hideInternalMetrics: gp.hideInternalMetrics !== false,
      hideOfflineNodes: Boolean(gp.hideOfflineNodes),
    },
  }
}

async function loadSettings(env, request, cache) {
  if (env && env.DB) {
    try {
      const row = await env.DB.prepare('SELECT value_json FROM app_settings WHERE id = ? LIMIT 1')
        .bind('global')
        .first()
      if (row?.value_json) {
        cachedSettings = JSON.parse(row.value_json)
        return cachedSettings
      }
    } catch (_) {}
  }
  if (cachedSettings) return cachedSettings
  try {
    const settingsCacheUrl = new URL('/api/_cache/settings', request.url)
    const cached = await cache.match(settingsCacheUrl.toString())
    if (cached) {
      cachedSettings = await cached.json()
      return cachedSettings
    }
  } catch (_) {}
  return {}
}

async function saveSettings(env, request, cache, nextSettings) {
  cachedSettings = nextSettings
  if (env && env.DB) {
    try {
      const nowIso = new Date().toISOString()
      await env.DB.prepare(
        'INSERT INTO app_settings (id, value_json, updated_at) VALUES (?, ?, ?) ' +
          'ON CONFLICT(id) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at'
      )
        .bind('global', JSON.stringify(nextSettings), nowIso)
        .run()
    } catch (_) {}
  }
  try {
    const settingsCacheUrl = new URL('/api/_cache/settings', request.url)
    await cache.put(
      settingsCacheUrl.toString(),
      new Response(JSON.stringify(nextSettings), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=2592000' },
      })
    )
  } catch (_) {}
}

async function sendNotification(title, message) {
  try {
    const settings = cachedSettings
    if (!settings || !settings.notifications) return
    const notif = settings.notifications
    if (notif.webhookEnabled && notif.webhookUrl) {
      await fetch(notif.webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          msg_type: 'text',
          text: `[Sprobe 警报] ${title}\n${message}\n时间: ${new Date().toISOString()}`,
          content: { text: `[Sprobe 警报] ${title}\n${message}` },
        }),
      })
    }
    if (notif.telegramEnabled && notif.telegramBotToken && notif.telegramChatId) {
      const tgUrl = `https://api.telegram.org/bot${notif.telegramBotToken}/sendMessage`
      await fetch(tgUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: notif.telegramChatId,
          text: `⚠️ *[Sprobe 监控报警]* ${title}\n\n${message}`,
          parse_mode: 'Markdown',
        }),
      })
    }
  } catch (err) {
    console.error('Failed to send alert notification:', err)
  }
}

export default {
  async fetch(request, env) {
    if (!ZERO_KV_MODE) {
      return errorRes(500, 'config_error', 'ZERO_KV_MODE must stay enabled')
    }
    const url = new URL(request.url)

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS })
    }

    const cache = caches.default

    // 1. POST /api/v1/ingest
    if (url.pathname === '/api/v1/ingest' && request.method === 'POST') {
      try {
        const encoding = (request.headers.get('content-encoding') || '').toLowerCase()
        let bodyText = ''
        if (encoding.includes('gzip') && request.body) {
          const decompressed = request.body.pipeThrough(new DecompressionStream('gzip'))
          bodyText = await new Response(decompressed).text()
        } else {
          bodyText = await request.text()
        }
        if (bodyText.length > MAX_BODY_BYTES) {
          return errorRes(413, 'payload_too_large', '批次解压后体积超过 4 MiB 上限')
        }

        const batch = JSON.parse(bodyText)
        if (batch.schema_version !== SCHEMA_VERSION) {
          return errorRes(422, 'validation_failed', `不支持的 schema_version: ${batch.schema_version}`)
        }
        const headerBatchId = request.headers.get('X-Sprobe-Batch-Id')
        const batchId = batch.batch_id || headerBatchId
        if (headerBatchId && batch.batch_id && headerBatchId !== batch.batch_id) {
          return errorRes(422, 'validation_failed', 'X-Sprobe-Batch-Id 与 body.batch_id 不一致')
        }
        const agentId = batch.agent_id
        const instanceId = batch.instance_id || 'default'
        const snapshots = Array.isArray(batch.snapshots) ? batch.snapshots : []
        if (!agentId || !batchId || snapshots.length === 0 || snapshots.length > MAX_SNAPSHOTS) {
          return errorRes(422, 'validation_failed', '批次缺少必需字段或快照数量越界')
        }

        const idemKey = `${agentId}:${instanceId}:${batchId}`
        if (await hasSeenBatch(env, idemKey)) {
          return jsonRes({
            schema_version: SCHEMA_VERSION,
            status: 'accepted',
            batch_id: batchId,
            accepted: 0,
            duplicates: snapshots.length,
            rejected: [],
            server_time: new Date().toISOString(),
          })
        }

        for (const snap of snapshots) {
          const issue = findForbiddenShorthand(snap)
          if (issue) {
            return errorRes(422, 'validation_failed', issue)
          }
        }

        await markBatchSeen(env, idemKey)

        snapshots.sort((a, b) => (a.sequence || 0) - (b.sequence || 0))
        const latest = snapshots[snapshots.length - 1]
        const prevRec = await loadNodeRecord(env, request, cache, agentId)
        const prevSnap = prevRec.snapshot
        const isNewer =
          !prevSnap ||
          Date.parse(latest.collected_at || 0) >= Date.parse(prevSnap.collected_at || 0)

        if (isNewer) {
          const nowIso = new Date().toISOString()
          const existingMeta = prevRec.meta || {}
          const netAgg = physicalThroughput(latest)
          const diskRatio = maxFilesystemUsage(latest)
          const diskCap = aggregateFilesystemCapacity(latest)
          const requestIp = extractRequestClientIp(request)
          const hostIps = Array.isArray(latest.host?.ip_addresses)
            ? latest.host.ip_addresses.map(normalizeIpCandidate).filter(Boolean)
            : existingMeta.host_ips || []

          const meta = applyConsoleOverridesToMeta(
            {
              agent_id: agentId,
              hostname: latest.agent?.hostname || latest.host?.hostname || 'unknown',
              os: latest.agent?.os || 'linux',
              arch: latest.agent?.arch || 'x86_64',
              labels: latest.agent?.labels || {},
              health: {
                status: latest.health?.status || 'ok',
                since: latest.health?.since || null,
              },
              kpis: {
                cpu_usage_ratio: latest.cpu?.total?.usage_ratio ?? null,
                memory_usage_ratio: latest.memory?.usage_ratio ?? null,
                load_average_1m: latest.load?.average_1m ?? null,
                uptime_seconds: latest.uptime?.host_seconds ?? null,
              },
              alerts: alertFlagsOf(latest),
              collected_at: latest.collected_at || nowIso,
              last_push_at: nowIso,
              last_heartbeat_at: existingMeta.last_heartbeat_at || null,
              wal_snapshots: existingMeta.wal_snapshots || 0,
              observed_ip: requestIp || existingMeta.observed_ip || null,
              host_ips: hostIps,
              cpu_logical_count:
                typeof latest.cpu?.logical_count === 'number' && latest.cpu.logical_count > 0
                  ? latest.cpu.logical_count
                  : null,
              cpu_physical_count:
                typeof latest.cpu?.physical_count === 'number' && latest.cpu.physical_count > 0
                  ? latest.cpu.physical_count
                  : null,
              memory_total_bytes:
                typeof latest.memory?.total_bytes === 'number' && latest.memory.total_bytes > 0
                  ? latest.memory.total_bytes
                  : null,
              memory_used_bytes:
                typeof latest.memory?.used_bytes === 'number' && latest.memory.used_bytes >= 0
                  ? latest.memory.used_bytes
                  : null,
              disk_total_bytes: diskCap.totalBytes,
              disk_used_bytes: diskCap.usedBytes,
              disk_usage_ratio: diskRatio,
              network_rx_bytes_per_sec: netAgg.receive,
              network_tx_bytes_per_sec: netAgg.transmit,
              physical_interface_count: netAgg.interfaceCount,
              cycle_outbound_bytes: latest.network?.cycle_outbound_bytes ?? null,
              cycle_limit_bytes: latest.network?.cycle_limit_bytes ?? null,
              cycle_outbound_ratio: latest.network?.cycle_outbound_ratio ?? null,
              console_updated_at: existingMeta.console_updated_at || null,
            },
            existingMeta.console_overrides || null
          )

          await saveNodeRecord(env, request, cache, agentId, meta, latest)

          // 告警冷却防风暴 (10 分钟)
          const nowAlert = Date.now()
          const lastAlert = lastAlertSentMap.get(agentId) || 0
          if (nowAlert - lastAlert >= 600_000) {
            if (!cachedSettings) {
              await loadSettings(env, request, cache)
            }
            const cpuRatio = meta.kpis.cpu_usage_ratio ?? 0
            const memRatio = meta.kpis.memory_usage_ratio ?? 0
            const cpuThresh = cachedSettings?.alertThresholds?.cpuRatio
              ? cachedSettings.alertThresholds.cpuRatio / 100
              : 0.9
            const memThresh = cachedSettings?.alertThresholds?.memRatio
              ? cachedSettings.alertThresholds.memRatio / 100
              : 0.95
            if (cpuRatio >= cpuThresh) {
              lastAlertSentMap.set(agentId, nowAlert)
              await sendNotification(
                `服务器高 CPU 告警: ${meta.hostname}`,
                `CPU 使用率 ${(cpuRatio * 100).toFixed(1)}%`
              )
            } else if (memRatio >= memThresh) {
              lastAlertSentMap.set(agentId, nowAlert)
              await sendNotification(
                `服务器高内存告警: ${meta.hostname}`,
                `内存使用率 ${(memRatio * 100).toFixed(1)}%`
              )
            }
          }
        }

        return jsonRes({
          schema_version: SCHEMA_VERSION,
          status: 'accepted',
          batch_id: batchId,
          accepted: snapshots.length,
          duplicates: 0,
          rejected: [],
          server_time: new Date().toISOString(),
        })
      } catch (err) {
        return errorRes(400, 'invalid_json', err.message || '请求体解析失败')
      }
    }

    // 2. POST /api/v1/heartbeat
    if (url.pathname === '/api/v1/heartbeat' && request.method === 'POST') {
      try {
        const hb = await request.json()
        const agentId = hb.agent_id
        if (!agentId) {
          return errorRes(422, 'validation_failed', '缺少 agent_id')
        }
        const nowIso = new Date().toISOString()
        const prevRec = await loadNodeRecord(env, request, cache, agentId)
        const existing = prevRec.meta || {
          agent_id: agentId,
          hostname: 'unknown',
          os: 'linux',
          arch: 'x86_64',
          labels: {},
          health: { status: hb.health_status || 'unknown', since: null },
          kpis: { cpu_usage_ratio: null, memory_usage_ratio: null, load_average_1m: null, uptime_seconds: null },
          alerts: { cpu_high: false, memory_high: false, disk_high: false },
          collected_at: null,
          last_push_at: null,
        }
        existing.last_heartbeat_at = nowIso
        const hbIp = extractRequestClientIp(request)
        if (hbIp && !existing.observed_ip) {
          existing.observed_ip = hbIp
        }
        if (typeof hb.wal_snapshots === 'number') {
          existing.wal_snapshots = hb.wal_snapshots
        }
        await saveNodeRecord(env, request, cache, agentId, existing, prevRec.snapshot)
        return jsonRes({ status: 'ok', server_time: nowIso })
      } catch (err) {
        return errorRes(400, 'invalid_json', err.message || 'Heartbeat 解析失败')
      }
    }

    // 3. GET /api/readonly/overview (标准契约信封 + ETag 304)
    if (url.pathname === '/api/readonly/overview' && request.method === 'GET') {
      const requestedView = url.searchParams.get('view') === 'full' ? 'full' : 'public'
      if (requestedView === 'full' && !(await isAuthorizedAdmin(request, env, request, cache))) {
        return errorRes(401, 'unauthorized', 'view=full 需要管理员认证')
      }

      const metaList = await listAllMeta(env, request, cache)
      const nowMs = Date.now()
      const summary = {
        total: metaList.length,
        online: 0,
        offline: 0,
        health: { ok: 0, degraded: 0, critical: 0, unknown: 0 },
        alerts: { cpu_high: 0, memory_high: 0, disk_high: 0 },
      }

      let latestCollected = ''
      let latestConsoleUpdated = ''
      const nodes = metaList.map((m) => {
        const online = isOnline(m, nowMs)
        if (online) summary.online += 1
        else summary.offline += 1

        const hStatus = m.health?.status || 'unknown'
        if (hStatus === 'ok') summary.health.ok += 1
        else if (hStatus === 'degraded') summary.health.degraded += 1
        else if (hStatus === 'critical') summary.health.critical += 1
        else summary.health.unknown += 1

        if (online && m.alerts) {
          if (m.alerts.cpu_high) summary.alerts.cpu_high += 1
          if (m.alerts.memory_high) summary.alerts.memory_high += 1
          if (m.alerts.disk_high) summary.alerts.disk_high += 1
        }

        if (m.collected_at && m.collected_at > latestCollected) {
          latestCollected = m.collected_at
        }
        if (m.console_updated_at && m.console_updated_at > latestConsoleUpdated) {
          latestConsoleUpdated = m.console_updated_at
        }

        const labels = filterLabels(m.labels, requestedView)
        const ipInfo = formatIpForView(resolveNodeIp(m, null), requestedView)
        return {
          agent_id: m.agent_id,
          display_name: displayNameFor(m.agent_id, labels, m.hostname, requestedView),
          os: m.os || 'linux',
          arch: m.arch || 'x86_64',
          labels,
          health: m.health || { status: 'unknown', since: null },
          kpis: m.kpis || {
            cpu_usage_ratio: null,
            memory_usage_ratio: null,
            load_average_1m: null,
            uptime_seconds: null,
          },
          collected_at: m.collected_at || null,
          online,
          console: {
            ...(requestedView === 'full' ? { hostname: m.hostname } : {}),
            ip_address: ipInfo.ip_address,
            ip_masked: ipInfo.ip_masked,
            ...(requestedView === 'full' && Array.isArray(m.host_ips) && m.host_ips.length > 0
              ? { host_ips: m.host_ips }
              : {}),
            cpu_logical_count: m.cpu_logical_count ?? null,
            cpu_physical_count: m.cpu_physical_count ?? null,
            memory_total_bytes: m.memory_total_bytes ?? null,
            memory_used_bytes: m.memory_used_bytes ?? null,
            disk_total_bytes: m.disk_total_bytes ?? null,
            disk_used_bytes: m.disk_used_bytes ?? null,
            last_seen: m.last_push_at || m.last_heartbeat_at || m.collected_at || null,
            last_push_at: m.last_push_at || null,
            last_heartbeat_at: m.last_heartbeat_at || null,
            wal_snapshots: m.wal_snapshots || 0,
            disk_usage_ratio: m.disk_usage_ratio ?? null,
            network_rx_bytes_per_sec: m.network_rx_bytes_per_sec ?? null,
            network_tx_bytes_per_sec: m.network_tx_bytes_per_sec ?? null,
            physical_interface_count: m.physical_interface_count ?? 0,
            cycle_outbound_bytes: m.cycle_outbound_bytes ?? null,
            cycle_limit_bytes: m.cycle_limit_bytes ?? null,
            cycle_outbound_ratio: m.cycle_outbound_ratio ?? null,
          },
        }
      })

      const etag = `W/"ov-${latestCollected}-${latestConsoleUpdated}-${nodes.length}-${requestedView}"`
      if (request.headers.get('If-None-Match') === etag) {
        return new Response(null, { status: 304, headers: { ...CORS_HEADERS, ETag: etag } })
      }

      return jsonRes(
        {
          schema_version: SCHEMA_VERSION,
          generated_at: new Date().toISOString(),
          view: requestedView,
          summary,
          nodes,
          next_cursor: null,
        },
        200,
        {
          ETag: etag,
          'Cache-Control':
            requestedView === 'full' ? 'private, no-store' : 'public, s-maxage=5, stale-while-revalidate=15',
          Vary: 'Authorization',
        }
      )
    }

    // 4. GET / PATCH / DELETE /api/readonly/nodes/:id
    if (url.pathname.startsWith('/api/readonly/nodes/') && request.method === 'PATCH') {
      if (!(await isAuthorizedAdmin(request, env, request, cache))) {
        return errorRes(401, 'unauthorized', '修改节点配置需要管理员鉴权')
      }
      const parts = url.pathname.split('/')
      const id = decodeURIComponent(parts[parts.length - 1] || '').trim()
      if (!id) {
        return errorRes(404, 'not_found', '缺少节点 agent_id')
      }
      const prevRec = await loadNodeRecord(env, request, cache, id)
      if (!prevRec.meta && !prevRec.snapshot) {
        return errorRes(404, 'node_not_found', `未找到节点 ${id}`)
      }
      try {
        const body = await request.json()
        const patch = {}
        if (typeof body?.display_name === 'string' && body.display_name.trim()) {
          patch.display_name = body.display_name.trim()
        }
        if (typeof body?.hostname === 'string' && body.hostname.trim()) {
          patch.hostname = body.hostname.trim()
        }
        if (typeof body?.region === 'string' && body.region.trim()) {
          patch.region = body.region.trim()
        }
        if (typeof body?.group === 'string' && body.group.trim()) {
          patch.group = body.group.trim()
        }
        if (typeof body?.os === 'string' && body.os.trim()) {
          patch.os = body.os.trim()
        }
        if (typeof body?.arch === 'string' && body.arch.trim()) {
          patch.arch = body.arch.trim()
        }
        if (typeof body?.ip_address === 'string') {
          const cleanIp = normalizeIpCandidate(body.ip_address)
          if (cleanIp) patch.ip_address = cleanIp
        }
        if (typeof body?.cycle_limit_bytes === 'number' && Number.isFinite(body.cycle_limit_bytes) && body.cycle_limit_bytes >= 0) {
          patch.cycle_limit_bytes = Math.round(body.cycle_limit_bytes)
        } else if (
          typeof body?.monthly_limit_gib === 'number' &&
          Number.isFinite(body.monthly_limit_gib) &&
          body.monthly_limit_gib >= 0
        ) {
          patch.cycle_limit_bytes = Math.round(body.monthly_limit_gib * 1024 * 1024 * 1024)
        }

        const baseMeta = {
          ...(prevRec.meta || {
            agent_id: id,
            hostname: prevRec.snapshot?.host?.hostname || prevRec.snapshot?.agent?.hostname || id,
            os: prevRec.snapshot?.agent?.os || 'linux',
            arch: prevRec.snapshot?.agent?.arch || 'x86_64',
            labels: prevRec.snapshot?.agent?.labels || {},
          }),
        }
        const nextOverrides = {
          ...(baseMeta.console_overrides || {}),
          ...patch,
        }
        baseMeta.console_updated_at = new Date().toISOString()
        applyConsoleOverridesToMeta(baseMeta, nextOverrides)
        const nextSnapshot = prevRec.snapshot
          ? applyConsoleOverridesToSnapshot(prevRec.snapshot, nextOverrides)
          : null

        await saveNodeRecord(env, request, cache, id, baseMeta, nextSnapshot)
        return jsonRes({
          status: 'updated',
          agent_id: id,
          display_name: displayNameFor(id, baseMeta.labels, baseMeta.hostname, 'full'),
          console_updated_at: baseMeta.console_updated_at,
        })
      } catch (err) {
        return errorRes(400, 'invalid_json', err.message || '节点更新参数解析失败')
      }
    }

    if (url.pathname.startsWith('/api/readonly/nodes/') && request.method === 'DELETE') {
      if (!(await isAuthorizedAdmin(request, env, request, cache))) {
        return errorRes(401, 'unauthorized', '删除节点需要管理员鉴权')
      }
      const parts = url.pathname.split('/')
      const id = decodeURIComponent(parts[parts.length - 1] || '').trim()
      if (!id) {
        return errorRes(404, 'not_found', '缺少节点 agent_id')
      }
      await deleteNodeRecord(env, request, cache, id)
      return jsonRes({ status: 'deleted', agent_id: id })
    }

    if (url.pathname.startsWith('/api/readonly/nodes/') && request.method === 'GET') {
      const parts = url.pathname.split('/')
      const id = decodeURIComponent(parts[parts.length - 1] || '').trim()
      if (!id) {
        return errorRes(404, 'not_found', '缺少节点 agent_id')
      }

      const requestedView = url.searchParams.get('view') === 'full' ? 'full' : 'public'
      if (requestedView === 'full' && !(await isAuthorizedAdmin(request, env, request, cache))) {
        return errorRes(401, 'unauthorized', '完整快照视图需要管理员鉴权')
      }

      const rec = await loadNodeRecord(env, request, cache, id)
      const snapshot = rec.snapshot
      if (!snapshot) {
        return errorRes(404, 'node_not_found', `未找到节点 ${id} 的近期快照`)
      }

      const meta = rec.meta || {}
      const effectiveSnap = applyConsoleOverridesToSnapshot(snapshot, meta.console_overrides)
      const ipInfo = formatIpForView(resolveNodeIp(meta, effectiveSnap), requestedView)
      const online = meta.last_push_at || meta.last_heartbeat_at ? isOnline(meta, Date.now()) : true
      return jsonRes(
        {
          schema_version: SCHEMA_VERSION,
          generated_at: new Date().toISOString(),
          view: requestedView,
          agent_runtime: {
            online,
            ip_address: ipInfo.ip_address,
            ip_masked: ipInfo.ip_masked,
            ...(requestedView === 'full' && Array.isArray(meta.host_ips) && meta.host_ips.length > 0
              ? { host_ips: meta.host_ips }
              : {}),
            cpu_logical_count: meta.cpu_logical_count ?? snapshot.cpu?.logical_count ?? null,
            cpu_physical_count: meta.cpu_physical_count ?? snapshot.cpu?.physical_count ?? null,
            memory_total_bytes: meta.memory_total_bytes ?? snapshot.memory?.total_bytes ?? null,
            memory_used_bytes: meta.memory_used_bytes ?? snapshot.memory?.used_bytes ?? null,
            disk_total_bytes: meta.disk_total_bytes ?? null,
            disk_used_bytes: meta.disk_used_bytes ?? null,
            last_push_at: meta.last_push_at || snapshot.collected_at || null,
            last_heartbeat_at: meta.last_heartbeat_at || null,
            wal_snapshots: meta.wal_snapshots || 0,
          },
          snapshot: requestedView === 'full' ? effectiveSnap : publicSnapshotProjection(effectiveSnap),
        },
        200,
        { 'Cache-Control': 'private, no-store', Vary: 'Authorization' }
      )
    }

    // 5. GET /api/auth/status, POST /api/auth/verify, POST /api/auth/password
    if (url.pathname === '/api/auth/status' && request.method === 'GET') {
      const adminAuth = await loadAdminAuth(env, request, cache)
      const customized = Boolean(adminAuth && adminAuth.password_hash)
      const expected = getExpectedAdminPassword(env)
      return jsonRes(
        {
          password_customized: customized,
          allow_default_hint: !customized && expected === 'sprobe2026',
        },
        200,
        { 'Cache-Control': 'no-store' }
      )
    }

    if (url.pathname === '/api/auth/verify' && request.method === 'POST') {
      try {
        const body = await request.json()
        const adminAuth = await loadAdminAuth(env, request, cache)
        const customized = Boolean(adminAuth && adminAuth.password_hash)
        const ok = await verifyPasswordMatch(body?.password, env, adminAuth)
        if (ok) {
          const token =
            customized && adminAuth.token_secret
              ? await signAdminSessionToken(adminAuth.token_secret)
              : getExpectedAdminPassword(env)
          return jsonRes({
            success: true,
            token,
            password_customized: customized,
            allow_default_hint: !customized && getExpectedAdminPassword(env) === 'sprobe2026',
          })
        }
        return jsonRes({ success: false, message: '管理员密码不正确' }, 401)
      } catch (err) {
        return errorRes(400, 'invalid_json', err.message || '请求无效')
      }
    }

    if (url.pathname === '/api/auth/password' && request.method === 'POST') {
      if (!(await isAuthorizedAdmin(request, env, request, cache))) {
        return errorRes(401, 'unauthorized', '修改管理员密码需要先验证当前管理员权限。')
      }
      try {
        const body = await request.json()
        const currentPassword = typeof body?.current_password === 'string' ? body.current_password : ''
        const newPasswordRaw = typeof body?.new_password === 'string' ? body.new_password : ''
        const newPassword = newPasswordRaw.trim()
        if (newPassword.length < 6 || newPassword.length > 128) {
          return errorRes(422, 'validation_failed', '新密码长度需在 6 到 128 个字符之间（且不能包含首尾空白）')
        }
        if (newPassword !== newPasswordRaw) {
          return errorRes(422, 'validation_failed', '新密码前后不能包含空格')
        }
        const adminAuth = await loadAdminAuth(env, request, cache)
        const currentOk = await verifyPasswordMatch(currentPassword, env, adminAuth)
        if (!currentOk) {
          return errorRes(401, 'invalid_current_password', '当前密码不正确')
        }
        const saltHex = toHex(crypto.getRandomValues(new Uint8Array(16)))
        const passwordHash = await derivePasswordHash(newPassword, saltHex, ADMIN_PBKDF2_ITERATIONS)
        const tokenSecret = toHex(crypto.getRandomValues(new Uint8Array(32)))
        const updatedAt = new Date().toISOString()
        await saveAdminAuth(env, request, cache, {
          algo: 'pbkdf2-sha256',
          iterations: ADMIN_PBKDF2_ITERATIONS,
          salt: saltHex,
          password_hash: passwordHash,
          token_secret: tokenSecret,
          updated_at: updatedAt,
        })
        const nextToken = await signAdminSessionToken(tokenSecret)
        return jsonRes({
          success: true,
          token: nextToken,
          password_customized: true,
          updated_at: updatedAt,
        })
      } catch (err) {
        return errorRes(400, 'invalid_json', err.message || '密码修改请求解析失败')
      }
    }

    // 6. GET/POST /api/settings
    if (url.pathname === '/api/settings') {
      if (request.method === 'GET') {
        const cur = await loadSettings(env, request, cache)
        const adminAuth = await loadAdminAuth(env, request, cache)
        const customized = Boolean(adminAuth && adminAuth.password_hash)
        const metaFields = {
          passwordCustomized: customized,
          allowDefaultHint: !customized && getExpectedAdminPassword(env) === 'sprobe2026',
        }
        const isAdmin = await isAuthorizedAdmin(request, env, request, cache)
        const payload = isAdmin ? { ...(cur || {}), ...metaFields } : { ...sanitizeSettingsForGuest(cur), ...metaFields }
        return jsonRes(payload, 200, { 'Cache-Control': 'private, no-store', Vary: 'Authorization' })
      }
      if (request.method === 'POST') {
        if (!(await isAuthorizedAdmin(request, env, request, cache))) {
          return errorRes(401, 'unauthorized', '安全设置已开启：请先验证管理员口令后再保存设置。')
        }
        try {
          const body = await request.json()
          const nextSettings = body && typeof body === 'object' ? { ...body } : {}
          delete nextSettings.passwordCustomized
          delete nextSettings.allowDefaultHint
          await saveSettings(env, request, cache, nextSettings)
          return jsonRes({ status: 'ok' })
        } catch (err) {
          return errorRes(400, 'invalid_json', err.message || '设置解析失败')
        }
      }
    }

    // 7. POST /api/alerts/test
    if (url.pathname === '/api/alerts/test' && request.method === 'POST') {
      if (!(await isAuthorizedAdmin(request, env, request, cache))) {
        return errorRes(401, 'unauthorized', '安全设置已开启：测试告警需要管理员权限。')
      }
      try {
        const body = await request.json()
        if (body?.notifications) {
          const cur = await loadSettings(env, request, cache)
          await saveSettings(env, request, cache, { ...cur, notifications: body.notifications })
        }
        await sendNotification('测试告警连通性', '这是一条来自 Cloudflare 边缘 Worker 的 Sprobe 监控测试消息。')
        return jsonRes({ status: 'ok' })
      } catch (err) {
        return errorRes(500, 'alert_failed', err.message || '告警测试失败')
      }
    }

    // 8. SPA 静态资源回退
    if (env.ASSETS) {
      return env.ASSETS.fetch(request)
    }
    return new Response('Not Found', { status: 404 })
  },
}
