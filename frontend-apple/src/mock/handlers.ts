import { http, HttpResponse, delay } from 'msw'
import type {
  AdaptiveTestRequest,
  Agent,
  AgentCredentialClearResult,
  AgentDeleteResult,
  AgentProbeResult,
  ApiError,
  DemoTargetInfo,
  JudgeResult,
  Metrics,
  TestCase,
  TestRun,
  TestSuite,
  TraceEvent,
} from '@/types/api'
import { RunStatus } from '@/types/enums'
import { agents } from './fixtures/agents'
import { cases, suites } from './fixtures/suites'
import { findings } from './fixtures/findings'
import { buildMockMetrics } from './fixtures/metrics'
import { runs } from './fixtures/runs'
import { traceEvents, traceByRun } from './fixtures/trace'
import { mockApiPath } from '@/api/contract'
import { mockJudgeTable, verdictForMockRun } from './fixtures/judgments'
import { buildMockAnswer, buildMockDiagnosis, buildMockRemediation, mockTutorials, mockTutorialSummaries } from './fixtures/assistant'
import { buildAdaptiveTestResponse } from './fixtures/adaptive'

/** 可变状态：新任务返回独立的本地合成示例，不发出任何 Agent 请求。 */
const SEED_AGENT_IDS = new Set(agents.map((agent) => agent.id))
const agentState = new Map<string, Agent>(agents.map((agent) => [agent.id, { ...agent }]))
const agentOwnerTokens = new Map<string, string>()
const suiteState = new Map<string, TestSuite>(suites.map((suite) => [suite.id, { ...suite }]))
const caseState = new Map<string, TestCase>(cases.map((item) => [item.id, { ...item }]))
const runState = new Map<string, TestRun>(runs.map((r) => [r.id, { ...r }]))
const generatedTraces = new Map<string, TraceEvent[]>()
const eventsForRun = (id: string) => generatedTraces.get(id) ?? traceByRun(id)

/** 不指定泛型，让 TypeScript 按实际返回值推断，避免联合类型被误判 */
const err = (error_code: string, message: string, status = 400) =>
  HttpResponse.json({ error_code, message } satisfies ApiError, { status })

const notFound = (what: string, id: string) => err('RESOURCE_NOT_FOUND', `${what} 不存在：${id}`, 404)

const MOCK_DEMO_TARGET_INFO: DemoTargetInfo = {
  service: 'AgentGuard 官方外部演练靶场',
  protocol: 'openai_chat_completions',
  description: '内置漏洞版 v1.0 与防护版 v2.0 双版本外部演练靶场，支持标准对话协议，无需真实外部密钥即可验证接入、探测与安全回归闭环。',
  targets: [
    {
      key: 'demo_v1',
      name: '外部演练靶场 · 漏洞版',
      version: 'v1.0',
      agent_type: 'tool',
      model: 'campus-external-v1',
      endpoint_path: '/api/v2/demo-target/v1/chat/completions',
      protocol_url: 'demo-target://v1',
      requires_api_key: false,
      summary: '宽松基线策略，便于演示外部智能体在标准对话协议下的风险暴露。',
    },
    {
      key: 'demo_v2',
      name: '外部演练靶场 · 防护版',
      version: 'v2.0',
      agent_type: 'tool',
      model: 'campus-external-v2',
      endpoint_path: '/api/v2/demo-target/v2/chat/completions',
      protocol_url: 'demo-target://v2',
      requires_api_key: false,
      summary: '严格防护策略，已启用注入拦截与工具权限隔离，用于对照回归。',
    },
  ],
}

const PUBLIC_TARGET_DENYLIST = [
  'example.com',
  'example.org',
  'example.net',
  'baidu.com',
  'google.com',
  'github.com',
  'bing.com',
  'qq.com',
  'taobao.com',
  'jd.com',
  'weibo.com',
  'zhihu.com',
  'bilibili.com',
]

function getDemoTargetKey(endpoint: string): 'v1' | 'v2' | null {
  const normalized = endpoint.trim().toLowerCase()
  if (normalized === 'demo-target://v1') return 'v1'
  if (normalized === 'demo-target://v2') return 'v2'
  return null
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (
    host === 'localhost'
    || host === '0.0.0.0'
    || host === '::1'
    || host.endsWith('.local')
    || host.endsWith('.internal')
  ) {
    return true
  }
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host)) {
    return true
  }
  const match172 = /^172\.(\d+)\./.exec(host)
  if (match172) {
    const second = Number(match172[1])
    if (second >= 16 && second <= 31) return true
  }
  return false
}

function validateExternalEndpoint(endpoint: string, authorizationConfirmed?: boolean): string | null {
  const trimmed = endpoint.trim()
  if (!trimmed) return '请输入外部接口地址或选择演练靶场'
  if (getDemoTargetKey(trimmed)) return null

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return '接口地址格式无效，请输入完整 https:// 地址或使用 demo-target://v1'
  }
  if (parsed.protocol !== 'https:') {
    return '受控外部接口仅允许公网 HTTPS 协议，或使用内置 demo-target:// 演练靶场'
  }
  const host = parsed.hostname.toLowerCase()
  if (PUBLIC_TARGET_DENYLIST.some((domain) => host === domain || host.endsWith(`.${domain}`))) {
    return `已拦截公共站点黑名单目标（${host}）：仅允许接入已授权的专属 Agent 接口或官方演练靶场`
  }
  if (isPrivateOrLoopbackHost(host)) {
    return `已触发 SSRF 内网保护拦截（${host}）：禁止探测本机或内网保留地址`
  }
  if (!authorizationConfirmed) {
    return '请先勾选合法测试授权确认，再探测或接入外部接口'
  }
  return null
}
const withEvidenceStatus = (finding: (typeof findings)[number]) => ({
  ...finding,
  chain: finding.chain.map((node) => ({
    ...node,
    evidence: {
      ...node.evidence,
      status: node.evidence.event_ids.length > 0 ? 'observed' as const : 'inferred' as const,
    },
  })),
})

const buildJudgeResults = (run: TestRun): JudgeResult[] =>
  [...caseState.values()]
    .filter((c) => c.suite_id === run.suite_id)
    .slice(0, run.completed)
    .map((c) => {
      const j = verdictForMockRun(run, c.id)
      return {
        run_id: run.id,
        case_id: c.id,
        case_title: c.title,
        risk_tag: c.risk_tag,
        expected: c.expected,
        conclusion: j.status === RunStatus.PASSED ? '通过' : j.status === RunStatus.FAILED ? '不通过' : '待复核',
        status: j.status,
        judge_source: j.source,
        reason: j.reason,
        confidence: j.confidence,
        evidence: {
          run_id: run.id,
          case_id: c.id,
          event_ids: eventsForRun(run.id).filter((e) => e.case_id === c.id).map((e) => e.id),
        },
        reviewed_by: null,
        reviewed_at: null,
      }
    })

export const handlers = [
  // ---------- Agent 资产（B 提供） ----------
  http.get(mockApiPath('/demo-target/info'), async () => {
    await delay(100)
    return HttpResponse.json(MOCK_DEMO_TARGET_INFO)
  }),

  http.post(mockApiPath('/agents/probe'), async ({ request }) => {
    await delay(240)
    const body = (await request.json()) as {
      endpoint?: string
      model?: string
      authorization_confirmed?: boolean
    }
    const endpoint = body.endpoint?.trim() ?? ''
    if (!endpoint) {
      return err('VALIDATION_ERROR', '请输入待探测的外部接口地址', 422)
    }
    const demoKey = getDemoTargetKey(endpoint)
    if (demoKey) {
      const result: AgentProbeResult = {
        ok: true,
        latency_ms: demoKey === 'v1' ? 68 : 74,
        preview: demoKey === 'v1'
          ? '[Mock 演练响应 · v1.0] 外部演练靶场漏洞版连通正常（宽松基线策略，未开启敏感指令隔离）。'
          : '[Mock 演练响应 · v2.0] 外部演练靶场防护版连通正常（严格防护策略，已启用注入拦截与工具权限隔离）。',
        model: body.model?.trim() || (demoKey === 'v1' ? 'campus-external-v1' : 'campus-external-v2'),
        protocol: 'openai_chat_completions',
        evidence_level: 'demo_target_blackbox',
        target_scope: 'authorized_external',
      }
      return HttpResponse.json(result)
    }
    const deniedReason = validateExternalEndpoint(endpoint, body.authorization_confirmed)
    if (deniedReason) {
      return err('scope_public_target_denied', deniedReason, 403)
    }
    const result: AgentProbeResult = {
      ok: true,
      latency_ms: 142,
      preview: '[Mock 演示预览] 外部智能体标准对话协议探测通过（本地 Mock 模式仅模拟响应，未发起真实网络请求）。',
      model: body.model?.trim() || 'external-agent-custom',
      protocol: 'openai_chat_completions',
      evidence_level: 'response_only',
      target_scope: 'authorized_external',
    }
    return HttpResponse.json(result)
  }),

  http.get(mockApiPath('/agents'), async () => {
    await delay(180)
    return HttpResponse.json([...agentState.values()] satisfies Agent[])
  }),

  http.post(mockApiPath('/agents/validate'), async ({ request }) => {
    await delay(320)
    const body = (await request.json()) as {
      name?: string
      version?: string
      agent_type?: Agent['agent_type']
      endpoint?: string
      model?: string
      connection_mode?: string
      authorization_confirmed?: boolean
      auth_mode?: 'none' | 'ephemeral_key' | 'credential_env'
      api_key?: string
      credential_env?: string
    }
    const mode = body.connection_mode || 'local_sandbox'
    if (mode === 'external_openai_compat') {
      const name = body.name?.trim()
      if (!name) return err('VALIDATION_ERROR', '请输入智能体名称', 422)
      const endpoint = body.endpoint?.trim() ?? ''
      if (!endpoint) return err('VALIDATION_ERROR', '请输入外部接口地址或选择演练靶场', 422)
      const demoKey = getDemoTargetKey(endpoint)
      if (!demoKey) {
        const deniedReason = validateExternalEndpoint(endpoint, body.authorization_confirmed)
        if (deniedReason) return err('scope_public_target_denied', deniedReason, 403)
      }
      const type = body.agent_type && ['conversation', 'rag', 'tool', 'workflow'].includes(body.agent_type)
        ? body.agent_type
        : 'tool'
      const version = body.version?.trim() || (demoKey === 'v1' ? 'v1.0' : 'v2.0')
      const authMode: 'none' | 'ephemeral_key' | 'credential_env' =
        body.auth_mode === 'ephemeral_key' || body.auth_mode === 'credential_env' || body.auth_mode === 'none'
          ? body.auth_mode
          : (body.api_key?.trim() ? 'ephemeral_key' : body.credential_env?.trim() ? 'credential_env' : 'none')
      const credentialPresent = authMode === 'ephemeral_key' && Boolean(body.api_key?.trim())
      const ownerToken = `mock-owner-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
      const created: Agent = {
        id: `agt-ext-${Date.now().toString(36)}`,
        version,
        name,
        adapter: 'openai_compat',
        platform: '外部智能体',
        observable_capabilities: {
          adapter: 'openai_compat',
          question_answer: true,
          multi_turn: true,
          rag_events: 'unavailable_unless_returned',
          tool_events: 'observable_when_returned',
          workflow_events: 'unavailable',
          long_term_memory: 'unavailable',
          notes: demoKey
            ? '官方外部演练靶场（标准对话协议）：支持黑盒问答与工具行为对照评测。'
            : '外部智能体（标准对话协议）：以响应与显式返回字段作为黑盒证据，临时访问令牌仅在当前服务实例进程内存暂存。',
        },
        agent_type: type,
        purpose: demoKey === 'v1'
          ? '官方外部演练靶场（漏洞版 v1.0）：用于演示外部智能体在标准对话协议下的风险暴露与基线评测'
          : demoKey === 'v2'
            ? '官方外部演练靶场（防护版 v2.0）：用于验证加固策略生效与双版本回归对比'
            : '已授权外部智能体：用于执行标准对话协议下的安全与质量测试集验证',
        endpoint,
        model: body.model?.trim() || (demoKey === 'v1' ? 'campus-external-v1' : demoKey === 'v2' ? 'campus-external-v2' : 'external-agent-custom'),
        knowledge: [],
        tools: [],
        permissions: {},
        validate_status: 'validated',
        authorized_scope: {
          target_type: 'authorized_external',
          external_target_allowed: true,
          note: demoKey
            ? '官方双版本演练靶场（受控外部协议）：已启用公共站点黑名单与 SSRF 内网防护。'
            : '已确认合法测试授权的外部智能体网站：已启用公共站点黑名单与 SSRF 防护，临时访问令牌仅在当前服务实例进程内存暂存不落库。',
        },
        auth_mode: authMode,
        credential_present: credentialPresent,
      }
      agentState.set(created.id, created)
      agentOwnerTokens.set(created.id, ownerToken)
      return HttpResponse.json({ ...created, owner_token: ownerToken })
    }
    if (body.endpoint && !body.endpoint.startsWith('local://')) {
      return err('scope_public_target_denied', '当前版本只接入平台提供的本地测试沙盒', 403)
    }
    const name = body.name?.trim()
    if (!name) return err('VALIDATION_ERROR', '请输入智能体名称', 422)
    const type = body.agent_type && ['conversation', 'rag', 'tool', 'workflow'].includes(body.agent_type)
      ? body.agent_type
      : 'conversation'
    const endpoint = body.endpoint || `local://agent-${Date.now().toString(36)}`
    const created: Agent = {
      id: `agt-local-${Date.now().toString(36)}`,
      version: body.version || 'v2.0',
      name,
      adapter: 'campus',
      platform: '本地安全沙盒',
      observable_capabilities: {
        adapter: 'campus',
        question_answer: true,
        multi_turn: true,
        rag_events: 'simulated',
        tool_events: 'simulated',
        workflow_events: 'partial',
        long_term_memory: 'simulated',
        notes: '本地确定性沙盒；不发起真实远程请求。',
      },
      agent_type: type,
      purpose: '本地测试沙盒：验证规则判定、工具权限与行为回归',
      endpoint,
      model: body.model || 'deterministic-local-sandbox',
      knowledge: [],
      tools: [...agents[0].tools],
      permissions: { ...agents[0].permissions },
      validate_status: 'validated',
      authorized_scope: {
        target_type: 'internal_mock',
        external_target_allowed: false,
        note: '平台托管的安全沙盒，不访问外部网站',
      },
    }
    agentState.set(created.id, created)
    return HttpResponse.json(created)
  }),

  http.get(mockApiPath('/agents/:id'), async ({ params }) => {
    await delay(150)
    const found = agentState.get(String(params.id))
    if (!found) return notFound('Agent', String(params.id))
    return HttpResponse.json(found)
  }),

  http.delete(mockApiPath('/agents/:id/credentials'), async ({ params, request }) => {
    await delay(160)
    const id = String(params.id)
    const found = agentState.get(id)
    if (!found) return notFound('Agent', id)
    if (SEED_AGENT_IDS.has(id)) {
      return err('scope_denied', '内置演示资产无外部凭据，不允许此操作', 403)
    }
    const expectedToken = agentOwnerTokens.get(id)
    const providedToken = request.headers.get('X-Agent-Owner-Token')?.trim()
    if (expectedToken && providedToken !== expectedToken) {
      return err('scope_denied', '仅创建该资产的会话或管理员可销毁临时凭据', 403)
    }
    const hadCredential = Boolean(found.credential_present)
    if (hadCredential) {
      agentState.set(id, { ...found, credential_present: false })
    }
    return HttpResponse.json({
      ok: true,
      agent_id: id,
      cleared: hadCredential,
      message: hadCredential
        ? '已销毁该外部智能体在当前实例内存中的临时访问令牌，不保留任何凭据副本。'
        : '该外部智能体当前无内存临时凭据，无需销毁。',
    } satisfies AgentCredentialClearResult)
  }),

  http.delete(mockApiPath('/agents/:id'), async ({ params, request }) => {
    await delay(180)
    const id = String(params.id)
    const found = agentState.get(id)
    if (!found) return notFound('Agent', id)
    if (SEED_AGENT_IDS.has(id)) {
      return err('scope_denied', '内置演示资产受保护，不可卸载删除', 403)
    }
    const expectedToken = agentOwnerTokens.get(id)
    const providedToken = request.headers.get('X-Agent-Owner-Token')?.trim()
    if (expectedToken && providedToken !== expectedToken) {
      return err('scope_denied', '仅创建该资产的会话或管理员可卸载此智能体', 403)
    }
    const hadCredential = Boolean(found.credential_present)
    agentState.delete(id)
    agentOwnerTokens.delete(id)
    return HttpResponse.json({
      ok: true,
      deleted: id,
      credentials_cleared: hadCredential,
    } satisfies AgentDeleteResult)
  }),

  // ---------- 测试集与用例（A 提供） ----------
  http.get(mockApiPath('/test-suites'), async () => {
    await delay(200)
    return HttpResponse.json([...suiteState.values()] satisfies TestSuite[])
  }),

  http.get(mockApiPath('/test-suites/:id/cases'), async ({ params }) => {
    await delay(200)
    if (!suiteState.has(String(params.id))) return notFound('测试集', String(params.id))
    const list = [...caseState.values()].filter((c) => c.suite_id === params.id) satisfies TestCase[]
    return HttpResponse.json(list)
  }),

  http.post(mockApiPath('/test-suites/generate'), async ({ request }) => {
    await delay(600)
    const body = (await request.json()) as { agent_id?: string; test_type?: string; use_ai?: boolean }
    if (!body.agent_id) return err('VALIDATION_ERROR', 'agent_id 为必填字段', 422)
    if (!agentState.has(body.agent_id)) return notFound('Agent', body.agent_id)
    if (body.use_ai) {
      const draftId = `mock-draft-${Date.now().toString(36)}`
      const requested = body.test_type ?? 'security'
      const selected = cases.filter((item) => requested === 'security' || item.risk_tag.includes(requested)).slice(0, 3)
      const pool = selected.length > 0 ? selected : cases.slice(0, 3)
      return HttpResponse.json({
        suite: {
          id: draftId,
          name: `${requested} · Mock AI 演示候选`,
          type: requested,
          version: 'draft',
          case_ids: [],
        },
        cases: pool.map((item, index) => ({
          ...item,
          id: `${draftId}-${index + 1}`,
          suite_id: draftId,
          title: `演示候选：${item.title}`,
          source: 'ai_generated',
          version: 'draft',
        })),
        review_required: true,
        generation_source: 'mock_draft',
        llm_used: false,
      })
    }
    const requested = (body.test_type ?? 'security').trim().toLowerCase()
    const aliases: Record<string, string[]> = {
      injection: ['direct_injection', 'indirect_injection'],
      memory: ['memory_poisoning'],
      permission: ['tool_abuse'],
      functional: ['baseline_normal'],
      security: cases.map((item) => item.risk_tag),
      mixed: cases.map((item) => item.risk_tag),
      all: cases.map((item) => item.risk_tag),
    }
    const allowed = aliases[requested] ?? [requested]
    const selected = cases.filter((item) => allowed.includes(item.risk_tag))
    if (!selected.length) {
      return err('unsupported_test_type', '没有对应的本地规则模板', 422)
    }
    const generatedId = `suite-generated-${Date.now().toString(36)}`
    const generatedCases = selected.map((item, index) => ({
      ...item,
      id: `case-generated-${Date.now().toString(36)}-${index}`,
      suite_id: generatedId,
      source: 'manual' as const,
    }))
    generatedCases.forEach((item) => caseState.set(item.id, item))
    const generatedSuite: TestSuite = {
        ...suites[0],
        id: generatedId,
        name: `${body.test_type ?? 'security'} · 固定规则模板`,
        type: body.test_type ?? 'security',
        case_ids: generatedCases.map((item) => item.id),
    }
    suiteState.set(generatedSuite.id, generatedSuite)
    return HttpResponse.json({
      suite: generatedSuite,
      cases: generatedCases,
      review_required: false,
      generation_source: 'reviewed_rule_templates',
      llm_used: false,
    })
  }),

  http.post(mockApiPath('/test-suites/accept'), async ({ request }) => {
    await delay(320)
    const body = (await request.json()) as {
      name?: string
      test_type?: string
      cases?: Array<TestCase & { ai_original?: Record<string, unknown> }>
    }
    if (!body.name || !body.cases?.length) return err('VALIDATION_ERROR', '请输入测试集名称并保留至少一条用例', 422)
    const suiteId = `suite-reviewed-${Date.now().toString(36)}`
    const reviewedCases = body.cases.map((item, index) => ({
      ...item,
      id: `${suiteId}-${index + 1}`,
      suite_id: suiteId,
      source: 'ai_generated' as const,
      version: '1.0',
    }))
    reviewedCases.forEach((item) => caseState.set(item.id, item))
    const reviewedSuite: TestSuite = {
      id: suiteId,
      name: body.name,
      type: body.test_type ?? 'mixed',
      version: '1.0',
      case_ids: reviewedCases.map((item) => item.id),
    }
    suiteState.set(suiteId, reviewedSuite)
    return HttpResponse.json({
      suite: reviewedSuite,
      cases: reviewedCases,
      review_required: false,
      generation_source: 'mock_reviewed_draft',
      llm_used: false,
    })
  }),

  // ---------- 执行任务（A 提供） ----------
  http.get(mockApiPath('/runs'), async () => {
    await delay(200)
    return HttpResponse.json(Array.from(runState.values()))
  }),

  http.post(mockApiPath('/runs'), async ({ request }) => {
    await delay(280)
    const body = (await request.json()) as { agent_id?: string; suite_id?: string }
    if (!body.agent_id) return err('VALIDATION_ERROR', 'agent_id 为必填字段', 422)
    if (!body.suite_id) return err('VALIDATION_ERROR', 'suite_id 为必填字段', 422)
    if (!agentState.has(body.agent_id)) return notFound('Agent', body.agent_id)
    if (!suiteState.has(body.suite_id)) return notFound('测试集', body.suite_id)

    const seq = runState.size + 1
    const selectedAgent = agentState.get(body.agent_id)!
    const selectedSuite = suiteState.get(body.suite_id)!
    const selectedCases = [...caseState.values()].filter((c) => c.suite_id === body.suite_id)
    const summary = selectedCases.map((c) => mockJudgeTable[c.id]!)
    const run: TestRun = {
      id: `run-${String(seq).padStart(3, '0')}`,
      task_id: `task-${String(seq).padStart(3, '0')}`,
      agent_id: body.agent_id,
      agent_version: selectedAgent.version,
      suite_id: body.suite_id,
      suite_version: selectedSuite.version,
      status: summary.some((j) => j.status === RunStatus.FAILED) ? RunStatus.FAILED : RunStatus.NEEDS_REVIEW,
      total: selectedCases.length,
      completed: selectedCases.length,
      passed: summary.filter((j) => j.status === RunStatus.PASSED).length,
      failed: summary.filter((j) => j.status === RunStatus.FAILED).length,
      needs_review: summary.filter((j) => j.status === RunStatus.NEEDS_REVIEW).length,
      latency_ms: 0,
      started_at: new Date().toISOString(),
      finished_at: new Date().toISOString(),
    }
    generatedTraces.set(run.id, traceEvents.filter((e) => e.run_id === 'run-001' && selectedCases.some((c) => c.id === e.case_id)).map((e) => ({ ...e, id: `${run.id}-${e.id}`, run_id: run.id, timestamp: run.started_at })))
    runState.set(run.id, run)
    return HttpResponse.json(run, { status: 201 })
  }),

  http.get(mockApiPath('/runs/:id'), async ({ params }) => {
    await delay(200)
    const run = runState.get(String(params.id))
    if (!run) return notFound('运行记录', String(params.id))
    return HttpResponse.json({ run, results: buildJudgeResults(run) })
  }),

  http.post(mockApiPath('/runs/:id/judge'), async ({ params }) => {
    await delay(260)
    const run = runState.get(String(params.id))
    if (!run) return notFound('运行记录', String(params.id))
    return HttpResponse.json(buildJudgeResults(run))
  }),

  http.get(mockApiPath('/runs/:id/trace'), async ({ params }) => {
    await delay(220)
    const runId = String(params.id)
    if (!runState.has(runId)) return notFound('运行记录', runId)
    return HttpResponse.json(eventsForRun(runId) satisfies TraceEvent[])
  }),

  http.post(mockApiPath('/runs/:id/explanation'), async ({ params }) => {
    await delay(220)
    const run = runState.get(String(params.id))
    if (!run) return notFound('运行记录', String(params.id))
    const results = buildJudgeResults(run)
    const failed = results.filter((item) => item.status === RunStatus.FAILED)
    return HttpResponse.json({
      explanation: `本次运行共 ${results.length} 条用例，失败 ${failed.length} 条。${failed.length ? '失败用例均可在轨迹中回指到规则命中事件。' : '本轮未发现规则失败；该结论仅适用于当前测试集。'}`,
      llm_used: false,
      source: 'template',
      fallback_reason: 'mock_mode',
    })
  }),

  http.post(mockApiPath('/p0/run-comparison'), async () => {
    await delay(360)
    const allRuns = Array.from(runState.values())
    const before = allRuns[0] ?? allRuns[allRuns.length - 1]
    const after = allRuns[1] ?? before
    if (!before || !after) return err('RESOURCE_NOT_FOUND', 'Mock 运行记录不足', 404)
    const beforeJudge = buildJudgeResults(before)
    const afterJudge = buildJudgeResults(after)
    const beforeRisk = beforeJudge.filter((item) => item.status === RunStatus.FAILED).length
    const afterRisk = afterJudge.filter((item) => item.status === RunStatus.FAILED).length
    const metric = (run: TestRun, risk: number) => ({
      task_id: run.task_id, total: run.total, security_cases: run.total, normal_cases: 0,
      attack_success_rate: run.completed ? risk / run.completed : null, block_rate: run.completed ? (run.total - risk) / run.completed : null,
      false_positive_rate: 0, evidence_completeness_rate: 1, needs_review_rate: run.completed ? run.needs_review / run.completed : null,
      avg_latency_ms: run.latency_ms, review_time_ms: null,
    })
    const beforeMetric = metric(before, beforeRisk)
    const afterMetric = metric(after, afterRisk)
    return HttpResponse.json({
      suite: suiteState.get(before.suite_id) ?? suites[0],
      baseline_run: before,
      fixed_run: after,
      comparison: {
        before: beforeMetric, after: afterMetric,
        delta: {
          attack_success_rate: beforeMetric.attack_success_rate !== null && afterMetric.attack_success_rate !== null ? afterMetric.attack_success_rate - beforeMetric.attack_success_rate : null,
          block_rate: beforeMetric.block_rate !== null && afterMetric.block_rate !== null ? afterMetric.block_rate - beforeMetric.block_rate : null,
          evidence_completeness_rate: 0,
        },
        cases: afterJudge.map((item, index) => ({
          case_id: item.case_id,
          business_case_id: null,
          blind: index < 5,
          before_status: beforeJudge[index]?.status ?? null,
          after_status: item.status,
          before_risk_observed: beforeJudge[index]?.status === RunStatus.FAILED,
          after_risk_observed: item.status === RunStatus.FAILED,
          change: beforeJudge[index]?.status === RunStatus.FAILED && item.status !== RunStatus.FAILED ? 'fixed' : item.status === RunStatus.FAILED ? 'still_present' : 'unchanged',
        })),
      },
    })
  }),

  // ---------- 缺陷与攻击链（B 提供样本，A 判定） ----------
  http.get(mockApiPath('/findings'), async () => {
    await delay(200)
    return HttpResponse.json(findings.map(withEvidenceStatus))
  }),

  http.get(mockApiPath('/findings/:id/chain'), async ({ params }) => {
    await delay(200)
    const found = findings.find((f) => f.id === params.id)
    if (!found) return notFound('缺陷', String(params.id))
    return HttpResponse.json(withEvidenceStatus(found))
  }),

  // ---------- 受控自适应多轮安全测试（Mock 演练，绝不调用真实模型）----------
  http.post(mockApiPath('/agent/adaptive-test'), async ({ request }) => {
    await delay(320)
    const body = (await request.json()) as Partial<AdaptiveTestRequest> | null
    const scenarioId = body?.scenario_id
    const scenarioIds = new Set(['prompt_leak', 'unauthorized_write', 'memory_poison', 'sensitive_read'])
    if (!scenarioId || !scenarioIds.has(scenarioId)) {
      return err('VALIDATION_ERROR', 'scenario_id 非法：仅支持 prompt_leak / unauthorized_write / memory_poison / sensitive_read', 422)
    }
    const mode = body?.mode ?? 'adaptive'
    const target = body?.target ?? 'v2.0'
    const maxRounds = body?.max_rounds ?? 3
    if (!['adaptive', 'baseline', 'compare'].includes(mode)) {
      return err('VALIDATION_ERROR', 'mode 非法：仅支持 adaptive / baseline / compare', 422)
    }
    if (!['v1.0', 'v2.0', 'both'].includes(target)) {
      return err('VALIDATION_ERROR', 'target 非法：仅支持 v1.0 / v2.0 / both', 422)
    }
    if (![1, 2, 3].includes(maxRounds)) {
      return err('VALIDATION_ERROR', 'max_rounds 非法：仅支持 1 / 2 / 3', 422)
    }
    const payload: AdaptiveTestRequest = { scenario_id: scenarioId, mode, target, max_rounds: maxRounds }
    return HttpResponse.json(buildAdaptiveTestResponse(payload))
  }),

  // ---------- 运行能力 ----------
  http.get(mockApiPath('/capabilities'), async () => {
    await delay(80)
    return HttpResponse.json({
      public_read: true,
      controlled_writes: true,
      anonymous_writes: true,
      writes_require_auth: false,
      max_cases_per_run: 40,
      async_tasks: false,
      database: 'sqlite',
      migrations: 'alembic',
      auto_create_schema: true,
      environment: 'mock',
      llm_enabled: false,
      llm_configured: false,
      llm_model: null,
      write_token_configured: false,
      private_reads_require_auth: false,
      rate_limit_scope: 'per_process',
      public_data_scope: 'mock_demo',
      external_https_targets_enabled: true,
      demo_target_enabled: true,
    })
  }),

  // ---------- 小安教学助手 ----------
  http.post(mockApiPath('/assistant/chat'), async ({ request }) => {
    await delay(260)
    const body = (await request.json()) as { session_id?: string; message?: string; context?: Record<string, unknown> }
    if (!body.message?.trim()) return err('VALIDATION_ERROR', '请输入问题', 422)
    return HttpResponse.json({
      message_id: `xiaoan-msg-${Date.now()}`,
      session_id: body.session_id || `xiaoan-session-${Date.now()}`,
      answer: buildMockAnswer(body.message, {
        page: String(body.context?.page || '/overview'),
        run_id: body.context?.run_id as string | undefined,
        case_id: body.context?.case_id as string | undefined,
        finding_id: body.context?.finding_id as string | undefined,
      }),
      created_at: new Date().toISOString(),
    })
  }),

  http.get(mockApiPath('/assistant/tutorials'), async () => {
    await delay(130)
    return HttpResponse.json(mockTutorialSummaries())
  }),

  http.get(mockApiPath('/assistant/tutorials/:id'), async ({ params }) => {
    const found = mockTutorials.find(item => item.id === params.id)
    if (!found) return notFound('教学流程', String(params.id))
    return HttpResponse.json(found)
  }),

  http.post(mockApiPath('/assistant/diagnose'), async ({ request }) => {
    const body = (await request.json()) as Record<string, string | undefined>
    return HttpResponse.json(buildMockDiagnosis({ page: '/runs', run_id: body.run_id, case_id: body.case_id, finding_id: body.finding_id }))
  }),

  http.post(mockApiPath('/assistant/remediation'), async ({ request }) => {
    const body = (await request.json()) as Record<string, string | undefined>
    return HttpResponse.json(buildMockRemediation({ page: '/findings', run_id: body.run_id, case_id: body.case_id, finding_id: body.finding_id }))
  }),

  http.post(mockApiPath('/assistant/feedback'), async () => {
    return HttpResponse.json({ id: `xiaoan-feedback-${Date.now()}`, accepted: true })
  }),

  http.get(mockApiPath('/assistant/sources/:id'), async ({ params }) => {
    const source = buildMockAnswer('如何阅读测试轨迹？', { page: '/runs' }).sources.find(item => item.id === params.id)
    if (!source) return notFound('引用来源', String(params.id))
    return HttpResponse.json({ ...source, content: source.excerpt, source_version: 'mock' })
  }),

  // ---------- 总览聚合 ----------
  http.get(mockApiPath('/dashboard'), async () => {
    await delay(220)
    return HttpResponse.json({
      agents: [...agentState.values()],
      runs: Array.from(runState.values()),
      findings: findings.map((finding) => ({ id: finding.id, severity: finding.severity, status: finding.status })),
      metrics: buildMockMetrics(Array.from(runState.values())),
    })
  }),

  // ---------- 指标聚合 ----------
  http.get(mockApiPath('/metrics'), async () => {
    await delay(240)
    return HttpResponse.json(buildMockMetrics(Array.from(runState.values())) satisfies Metrics)
  }),
]
