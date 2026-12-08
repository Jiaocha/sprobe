import type {
  NodeDetailResponse,
  OverviewResponse,
  NodeOverviewWireItem,
} from '../types/contract'

export class ApiError extends Error {
  status: number
  code: string
  retryable: boolean

  constructor(status: number, code: string, message: string, retryable = false) {
    super(message)
    this.status = status
    this.code = code
    this.retryable = retryable
  }
}

async function parseErrorResponse(res: Response): Promise<ApiError> {
  let code = `http_${res.status}`
  let message = `请求失败 (${res.status})`
  let retryable = res.status >= 500 || res.status === 429
  try {
    const body = await res.json()
    if (body?.error) {
      code = body.error.code || code
      message = body.error.message || message
      if (typeof body.error.retryable === 'boolean') {
        retryable = body.error.retryable
      }
    } else if (body?.message) {
      message = body.message
    }
  } catch (_) {}
  return new ApiError(res.status, code, message, retryable)
}

export async function fetchOverviewApi(
  token?: string | null,
  signal?: AbortSignal
): Promise<OverviewResponse> {
  const headers: Record<string, string> = {}
  const viewParam = token ? '?view=full' : ''
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }

  const res = await fetch(`/api/readonly/overview${viewParam}`, { headers, signal })
  if (!res.ok) {
    throw await parseErrorResponse(res)
  }

  const text = await res.text()
  if (text.trim().startsWith('<')) {
    throw new ApiError(502, 'spa_fallback', '未检测到后端 API 服务（返回了 HTML）', true)
  }

  const raw = JSON.parse(text) as OverviewResponse | NodeOverviewWireItem[]
  if (Array.isArray(raw)) {
    return {
      schema_version: '1.0',
      generated_at: new Date().toISOString(),
      view: token ? 'full' : 'public',
      summary: {
        total: raw.length,
        online: raw.filter((n) => n.online).length,
        offline: raw.filter((n) => !n.online).length,
        health: { ok: raw.length, degraded: 0, critical: 0, unknown: 0 },
        alerts: { cpu_high: 0, memory_high: 0, disk_high: 0 },
      },
      nodes: raw,
      next_cursor: null,
    }
  }
  return raw
}

export async function fetchNodeDetailApi(
  agentId: string,
  view: 'public' | 'full',
  token?: string | null,
  signal?: AbortSignal
): Promise<NodeDetailResponse> {
  const headers: Record<string, string> = {}
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }
  const res = await fetch(`/api/readonly/nodes/${encodeURIComponent(agentId)}?view=${view}`, {
    headers,
    signal,
  })
  if (!res.ok) {
    throw await parseErrorResponse(res)
  }
  const text = await res.text()
  if (text.trim().startsWith('<')) {
    throw new ApiError(502, 'spa_fallback', '未检测到节点详情 API 服务', true)
  }
  return JSON.parse(text) as NodeDetailResponse
}

export interface VerifyAdminResult {
  success: boolean
  token?: string
  password_customized?: boolean
  allow_default_hint?: boolean
}

export async function verifyAdminApi(password: string): Promise<VerifyAdminResult> {
  const res = await fetch('/api/auth/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  })
  if (res.ok) {
    const data = await res.json()
    return {
      success: Boolean(data?.success),
      token: typeof data?.token === 'string' ? data.token : undefined,
      password_customized: typeof data?.password_customized === 'boolean' ? data.password_customized : undefined,
      allow_default_hint: typeof data?.allow_default_hint === 'boolean' ? data.allow_default_hint : undefined,
    }
  }
  if (res.status === 401) {
    return { success: false }
  }
  throw await parseErrorResponse(res)
}

export async function changePasswordApi(
  currentPassword: string,
  newPassword: string,
  token: string
): Promise<{ success: boolean; token: string; updated_at?: string }> {
  const res = await fetch('/api/auth/password', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      current_password: currentPassword,
      new_password: newPassword,
    }),
  })
  if (!res.ok) {
    throw await parseErrorResponse(res)
  }
  return (await res.json()) as { success: boolean; token: string; updated_at?: string }
}

export async function fetchSettingsApi<T>(token?: string | null): Promise<Partial<T> | null> {
  const headers: Record<string, string> = {}
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }
  const res = await fetch('/api/settings', { headers })
  if (!res.ok) return null
  const text = await res.text()
  if (text.trim().startsWith('<')) return null
  return JSON.parse(text) as Partial<T>
}

export async function saveSettingsApi<T>(settings: T, token: string): Promise<void> {
  const res = await fetch('/api/settings', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(settings),
  })
  if (!res.ok) {
    throw await parseErrorResponse(res)
  }
}

export async function sendTestAlertApi(notifications: unknown, token: string): Promise<void> {
  const res = await fetch('/api/alerts/test', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ notifications }),
  })
  if (!res.ok) {
    throw await parseErrorResponse(res)
  }
}

export interface UpdateNodePayload {
  hostname?: string
  display_name?: string
  os?: string
  arch?: string
  region?: string
  group?: string
  cycle_start_day?: number
  monthly_limit_gib?: number
}

export async function updateNodeApi(
  agentId: string,
  payload: UpdateNodePayload,
  token: string
): Promise<void> {
  const res = await fetch(`/api/readonly/nodes/${encodeURIComponent(agentId)}`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
  })
  if (!res.ok) {
    throw await parseErrorResponse(res)
  }
}

export async function deleteNodeApi(agentId: string, token: string): Promise<void> {
  const res = await fetch(`/api/readonly/nodes/${encodeURIComponent(agentId)}`, {
    method: 'DELETE',
    headers: {
      Authorization: `Bearer ${token}`,
    },
  })
  if (!res.ok && res.status !== 404) {
    throw await parseErrorResponse(res)
  }
}
