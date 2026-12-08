// 只读/写入接口共用的响应与鉴权辅助
// 口径来源：docs/frontend/sprobe_v1_2.md 6.1 / 6.5 / 6.6

import type { Env, PagesContext } from './types'

export const SCHEMA_VERSION = '1.0'

export function jsonResponse(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    },
  })
}

export function errorResponse(
  code: string,
  message: string,
  status: number,
  retryable = false,
  extraHeaders: Record<string, string> = {}
): Response {
  const requestId = `req_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`
  return jsonResponse(
    {
      error: {
        code,
        message: message.slice(0, 1024),
        retryable,
        request_id: requestId,
        server_time: new Date().toISOString(),
      },
    },
    status,
    extraHeaders
  )
}

export type View = 'public' | 'full'

export interface ViewDecision {
  view: View
  authorized: boolean
  error?: Response
}

function decodeJwtPayload(jwt: string): Record<string, unknown> | null {
  const parts = jwt.split('.')
  if (parts.length < 2) return null
  try {
    const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4)
    const json = atob(padded)
    return JSON.parse(json) as Record<string, unknown>
  } catch {
    return null
  }
}

/** 私有模式下的鉴权：Cloudflare Access 注入的 JWT，或本地只读令牌 */
export function isAuthorized(request: Request, env: Env): boolean {
  const accessJwt = request.headers.get('Cf-Access-Jwt-Assertion')
  if (accessJwt) {
    if (!env.ACCESS_AUD) return true
    const payload = decodeJwtPayload(accessJwt)
    const aud = payload?.aud
    if (typeof aud === 'string') return aud === env.ACCESS_AUD
    if (Array.isArray(aud)) return aud.includes(env.ACCESS_AUD)
    return false
  }
  const bearer = request.headers.get('Authorization')
  if (bearer && bearer.startsWith('Bearer ') && env.READONLY_TOKEN) {
    return bearer.slice(7).trim() === env.READONLY_TOKEN
  }
  return false
}

/**
 * 解析 view 参数：
 * - 默认 public；非法值 400 invalid_query
 * - view=full 需要认证：public 模式直接 403 forbidden（6.1「public 模式只允许 view=public」）
 * - private 模式缺 JWT → 401 unauthenticated
 */
export function resolveView(request: Request, env: Env): ViewDecision {
  const url = new URL(request.url)
  const raw = (url.searchParams.get('view') || 'public').toLowerCase()
  if (raw !== 'public' && raw !== 'full') {
    return {
      view: 'public',
      authorized: false,
      error: errorResponse('invalid_query', 'view 参数只能为 public 或 full', 400),
    }
  }
  if (raw === 'public') return { view: 'public', authorized: true }

  const privateMode = (env.ACCESS_MODE || 'public').toLowerCase() === 'private'
  if (!privateMode) {
    return {
      view: 'public',
      authorized: false,
      error: errorResponse('forbidden', '当前部署为 public 模式，只允许 view=public', 403),
    }
  }
  if (!isAuthorized(request, env)) {
    return {
      view: 'public',
      authorized: false,
      error: errorResponse('unauthenticated', '缺少有效的 Cloudflare Access 断言', 401),
    }
  }
  return { view: 'full', authorized: true }
}

export function cacheHeaders(view: View, kind: 'overview' | 'detail' | 'history'): Record<string, string> {
  if (kind === 'history') {
    return { 'Cache-Control': 'private, max-age=15', Vary: 'Authorization, Cf-Access-Jwt-Assertion' }
  }
  if (view === 'full') {
    return { 'Cache-Control': 'private, no-store', Vary: 'Authorization, Cf-Access-Jwt-Assertion' }
  }
  if (kind === 'overview') {
    return { 'Cache-Control': 'public, s-maxage=10, stale-while-revalidate=30' }
  }
  return { 'Cache-Control': 'public, s-maxage=10' }
}

export function getParams(context: PagesContext<Env>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(context.params || {})) {
    out[key] = Array.isArray(value) ? String(value[0]) : String(value)
  }
  return out
}
