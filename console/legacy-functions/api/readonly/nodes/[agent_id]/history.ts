// Cloudflare Pages Functions: GET /api/readonly/nodes/{agent_id}/history
// 口径：docs/frontend/sprobe_v1_2.md 6.4（548-601）
// - 仅认证可达；公开模式返回 403（601「公开模式调用 history 返回 401/403」）
// - 只查 metrics_1m；缺失点为 null 不补 0
// - 网络吞吐在网络侧写入时已按 class == "physical" 非从属接口汇总，此处标记 network_aggregation

import { cacheHeaders, errorResponse, getParams, isAuthorized, jsonResponse } from '../../../../_lib/http'
import { isStepKey, isWindowKey, loadHistory } from '../../../../_lib/history'
import type { Env, PagesFunction } from '../../../../_lib/types'

export const onRequestGet: PagesFunction<Env> = async (context) => {
  const { request, env } = context
  const headers = cacheHeaders('full', 'history')
  const privateMode = (env.ACCESS_MODE || 'public').toLowerCase() === 'private'

  if (!isAuthorized(request, env)) {
    return privateMode
      ? errorResponse('unauthenticated', '缺少有效的 Cloudflare Access 断言', 401, false, headers)
      : errorResponse('forbidden', '公开模式不提供历史序列', 403, false, headers)
  }

  const agentId = getParams(context).agent_id
  if (!agentId) {
    return errorResponse('invalid_query', '缺少 agent_id 路径参数', 400, false, headers)
  }

  const url = new URL(request.url)
  const windowRaw = (url.searchParams.get('window') || '1h').toLowerCase()
  const stepRaw = (url.searchParams.get('step') || '60s').toLowerCase()
  if (!isWindowKey(windowRaw)) {
    return errorResponse('invalid_query', 'window 只能是 15m/1h/6h/24h', 400, false, headers)
  }
  if (!isStepKey(stepRaw)) {
    return errorResponse('invalid_query', 'step 只能是 60s/300s', 400, false, headers)
  }

  try {
    const exists = await env.DB.prepare('SELECT 1 AS ok FROM agents WHERE agent_id = ?').bind(agentId).first<{ ok: number }>()
    if (!exists) {
      return errorResponse('not_found', `主机 ${agentId} 不存在`, 404, false, headers)
    }
    const history = await loadHistory(env, agentId, windowRaw, stepRaw)
    return jsonResponse(
      {
        schema_version: '1.0',
        generated_at: new Date().toISOString(),
        agent_id: agentId,
        window: windowRaw,
        step: stepRaw,
        network_aggregation: 'physical_only',
        points: history.points,
        truncated: history.truncated,
      },
      200,
      headers
    )
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return errorResponse('internal', `历史序列查询失败: ${message}`, 500, true, headers)
  }
}
