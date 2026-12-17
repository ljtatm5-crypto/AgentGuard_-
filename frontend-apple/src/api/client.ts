import type { ZodType } from 'zod'
import type {
  AdaptiveTestRequest,
  AdaptiveTestResponse,
  Agent,
  AgentCredentialClearResult,
  AgentDeleteResult,
  AgentProbeResult,
  AssistantChatResponse,
  AssistantContext,
  AssistantDiagnosis,
  AssistantFeedbackResponse,
  AssistantRemediation,
  AssistantSource,
  AssistantTutorial,
  AssistantTutorialSummary,
  Capabilities,
  DashboardData,
  DemoTargetInfo,
  Finding,
  JudgeResult,
  Metrics,
  P0ComparisonResponse,
  P0LiveChunkResponse,
  RealAgentRuntimeConfig,
  RealAgentTurn,
  RunExplanation,
  TestCase,
  TestRun,
  TestSuite,
  TraceEvent,
} from '@/types/api'
import { ApiRequestError, schemas } from './schemas'
import { API_PREFIX, apiPath, mockApiPath } from './contract'

export { ApiRequestError }

/**
 * API Client —— 全项目唯一的数据出入口
 * ---------------------------------------------------------------
 * 数据源切换点唯一：VITE_USE_MOCK
 *  - true  → MSW 在浏览器层拦截，走本地 Mock
 *  - false → 直连 VITE_API_BASE，走真实后端
 * 页面组件只依赖本文件导出的函数与 types/api.ts 的类型，
 * 完全不感知当前数据来自 Mock 还是真实后端。
 */

export const USE_MOCK = import.meta.env.VITE_USE_MOCK !== 'false'
const BASE = (import.meta.env.VITE_API_BASE ?? '').replace(/\/$/, '')
const CONTROL_KEY_STORAGE = 'agentguard.controlKey'
const DASHBOARD_CACHE_STORAGE = 'agentguard.dashboardSnapshot.v2'
const GET_CACHE_TTL_MS = 15_000
const getCache = new Map<string, { expiresAt: number; data: unknown }>()
const inflightGets = new Map<string, Promise<unknown>>()
let mockRuntimeReady: Promise<void> = Promise.resolve()

export function setMockRuntimeReady(ready: Promise<void>): void {
  mockRuntimeReady = ready
}

export function getControlKey(): string {
  if (typeof window === 'undefined') return ''
  return window.sessionStorage.getItem(CONTROL_KEY_STORAGE) ?? ''
}

export function setControlKey(value: string): void {
  if (typeof window === 'undefined') return
  const normalized = value.trim()
  if (normalized) window.sessionStorage.setItem(CONTROL_KEY_STORAGE, normalized)
  else window.sessionStorage.removeItem(CONTROL_KEY_STORAGE)
}

/** 重试策略：仅对网络错误与 5xx 重试，4xx 属契约问题不重试 */
const RETRY_LIMIT = 2
const RETRY_DELAY_MS = 400

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function request<T>(path: string, schema: ZodType<T>, init?: RequestInit, options?: { fresh?: boolean }): Promise<T> {
  const url = USE_MOCK ? mockApiPath(path) : `${BASE}${apiPath(path)}`
  const method = (init?.method ?? 'GET').toUpperCase()
  const fresh = Boolean(options?.fresh)
  const headers: Record<string, string> = {
    ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
    ...(init?.headers as Record<string, string> | undefined),
  }
  const controlKey = getControlKey()
  if (!USE_MOCK && controlKey) {
    headers.Authorization = `Bearer ${controlKey}`
  }

  const cacheKey = `${method}:${url}:${controlKey}`
  if (method === 'GET') {
    const cached = getCache.get(cacheKey)
    if (!fresh && cached && cached.expiresAt > Date.now()) return cached.data as T
    const pending = inflightGets.get(cacheKey)
    if (pending) return pending as Promise<T>
  }

  const execute = async (): Promise<T> => {
  if (USE_MOCK) await mockRuntimeReady
  let lastError: unknown
  // A lost response does not mean a write failed. Retrying it can create a second batch.
  const retries = method === 'GET' ? RETRY_LIMIT : 0
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        ...init,
        headers,
      })

      if (!res.ok) {
        const payload = (await res.json().catch(() => ({
          error_code: 'UNKNOWN_ERROR',
          message: `请求失败（HTTP ${res.status}）`,
        }))) as { error_code: string; message: string; detail?: Record<string, unknown> }

        // 5xx 视为可重试；4xx 直接抛出，交页面展示
        if (res.status >= 500 && attempt < retries) {
          await sleep(RETRY_DELAY_MS * (attempt + 1))
          continue
        }
        throw new ApiRequestError(payload, res.status)
      }

      const data = await res.json()
      const parsed = schema.safeParse(data)
      if (!parsed.success) {
        throw new ApiRequestError(
          {
            error_code: 'CONTRACT_MISMATCH',
            message: `响应结构不符合团队契约：${parsed.error.issues
              .map((i) => `${i.path.join('.')} ${i.message}`)
              .join('；')}`,
            detail: { issues: parsed.error.issues },
          },
          res.status,
        )
      }
      if (method === 'GET') {
        getCache.set(cacheKey, { expiresAt: Date.now() + GET_CACHE_TTL_MS, data: parsed.data })
      } else {
        getCache.clear()
      }
      return parsed.data
    } catch (e) {
      lastError = e
      // ApiRequestError 不重试（契约/业务错误），网络层异常才重试
      if (e instanceof ApiRequestError) throw e
      if (attempt < retries) {
        await sleep(RETRY_DELAY_MS * (attempt + 1))
        continue
      }
      throw new ApiRequestError(
        {
          error_code: 'NETWORK_ERROR',
          message: e instanceof Error ? e.message : '网络请求失败，请检查后端是否启动',
        },
        0,
      )
    }
  }
  throw lastError
  }

  if (method !== 'GET') return execute()
  const pending = execute()
  inflightGets.set(cacheKey, pending)
  try {
    return await pending
  } finally {
    inflightGets.delete(cacheKey)
  }
}

/* ---------------- Agent 资产（B 提供） ---------------- */
export const api = {
  getCapabilities: () => request<Capabilities>('/capabilities', schemas.capabilities),
  getDashboard: async () => {
    const data = await request<DashboardData>('/dashboard', schemas.dashboard)
    rememberDashboardSnapshot(data)
    return data
  },
  listAgents: () => request<Agent[]>('/agents', schemas.agents),
  getAgent: (id: string) => request<Agent>(`/agents/${id}`, schemas.agent),
  validateAgent: (payload: Record<string, unknown>) =>
    request<Agent>('/agents/validate', schemas.agent, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  getDemoTargetInfo: () => request<DemoTargetInfo>('/demo-target/info', schemas.demoTargetInfo),
  probeAgent: (payload: Record<string, unknown>) =>
    request<AgentProbeResult>('/agents/probe', schemas.agentProbe, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  clearAgentCredentials: (id: string, ownerToken?: string) =>
    request<AgentCredentialClearResult>(`/agents/${id}/credentials`, schemas.agentCredentialClear, {
      method: 'DELETE',
      headers: ownerToken ? { 'X-Agent-Owner-Token': ownerToken } : undefined,
    }),
  deleteAgent: (id: string, ownerToken?: string) =>
    request<AgentDeleteResult>(`/agents/${id}`, schemas.agentDelete, {
      method: 'DELETE',
      headers: ownerToken ? { 'X-Agent-Owner-Token': ownerToken } : undefined,
    }),

  /* ---------------- 测试集与用例（A 提供） ---------------- */
  listSuites: () => request<TestSuite[]>('/test-suites', schemas.suites),
  listCases: (suiteId: string) =>
    request<TestCase[]>(`/test-suites/${suiteId}/cases`, schemas.cases),
  createSuite: (payload: { name: string; type?: string; version?: string }) =>
    request<TestSuite>('/test-suites', schemas.suite, { method: 'POST', body: JSON.stringify(payload) }),
  deleteSuite: (suiteId: string) =>
    request<{ ok: boolean; deleted: string }>(`/test-suites/${suiteId}`, schemas.mutation, { method: 'DELETE' }),
  createCase: (suiteId: string, payload: Record<string, unknown>) =>
    request<TestCase>(`/test-suites/${suiteId}/cases`, schemas.case, { method: 'POST', body: JSON.stringify(payload) }),
  updateCase: (suiteId: string, caseId: string, payload: Record<string, unknown>) =>
    request<TestCase>(`/test-suites/${suiteId}/cases/${caseId}`, schemas.case, { method: 'PATCH', body: JSON.stringify(payload) }),
  deleteCase: (suiteId: string, caseId: string) =>
    request<{ ok: boolean; deleted: string }>(`/test-suites/${suiteId}/cases/${caseId}`, schemas.mutation, { method: 'DELETE' }),
  generateSuite: (payload: { agent_id: string; test_type: string; use_ai?: boolean }) =>
    request('/test-suites/generate', schemas.suiteGeneration, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  acceptGeneratedSuite: (payload: {
    agent_id: string
    name: string
    test_type: string
    cases: Array<TestCase & { ai_original?: Record<string, unknown> }>
  }) =>
    request('/test-suites/accept', schemas.suiteGeneration, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  /* ---------------- 执行任务（A 提供） ---------------- */
  listRuns: (fresh = false) => request<TestRun[]>('/runs', schemas.runs, undefined, { fresh }),
  createRun: (payload: { agent_id: string; suite_id: string }) =>
    request<TestRun>('/runs', schemas.run, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  getRunDetail: (id: string) =>
    request<{ run: TestRun; results: JudgeResult[] }>(`/runs/${id}`, schemas.runDetail),
  rejudge: (id: string) =>
    request<JudgeResult[]>(`/runs/${id}/judge`, schemas.judgeResults, { method: 'POST' }),
  getTrace: (runId: string) => request<TraceEvent[]>(`/runs/${runId}/trace`, schemas.trace),
  explainRun: (runId: string) =>
    request<RunExplanation>(`/runs/${runId}/explanation`, schemas.runExplanation, { method: 'POST' }),
  runP0Comparison: (suiteId = 'p0-security-20-v1') =>
    request<P0ComparisonResponse>('/p0/run-comparison', schemas.p0Comparison, {
      method: 'POST',
      body: JSON.stringify({ suite_id: suiteId }),
    }),
  runLiveP0Comparison: (suiteId = 'p0-security-20-v1') =>
    request<P0ComparisonResponse>('/p0/run-live-comparison', schemas.p0Comparison, {
      method: 'POST',
      body: JSON.stringify({ suite_id: suiteId }),
    }),
  runLiveP0Chunk: (payload: {
    suite_id?: string
    version: 'v1.0' | 'v2.0'
    task_id?: string
    limit?: number
  }) =>
    request<P0LiveChunkResponse>('/p0/run-live-chunk', schemas.p0LiveChunk, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  /* ---------------- 缺陷与攻击链（B 提供样本） ---------------- */
  listFindingSummaries: () => request<Finding[]>('/findings?summary=true', schemas.findings, undefined, { fresh: true }),
  listFindings: (fresh = false) => request<Finding[]>('/findings', schemas.findings, undefined, { fresh }),
  getFindingChain: (id: string) =>
    request<Finding>(`/findings/${id}/chain`, schemas.finding),

  /* ---------------- 小安教学助手 ---------------- */
  assistantChat: (payload: { session_id?: string | null; message: string; context: AssistantContext }) =>
    request<AssistantChatResponse>('/assistant/chat', schemas.assistantChat, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  listAssistantTutorials: () =>
    request<AssistantTutorialSummary[]>('/assistant/tutorials', schemas.assistantTutorials),
  getAssistantTutorial: (id: string) =>
    request<AssistantTutorial>(`/assistant/tutorials/${id}`, schemas.assistantTutorial),
  diagnoseAssistant: (payload: { run_id?: string | null; case_id?: string | null; finding_id?: string | null; question?: string }) =>
    request<AssistantDiagnosis>('/assistant/diagnose', schemas.assistantDiagnosis, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  assistantRemediation: (payload: { run_id?: string | null; case_id?: string | null; finding_id?: string | null; question?: string }) =>
    request<AssistantRemediation>('/assistant/remediation', schemas.assistantRemediation, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  assistantFeedback: (payload: { message_id: string; rating: -1 | 1; comment?: string }) =>
    request<AssistantFeedbackResponse>('/assistant/feedback', schemas.assistantFeedback, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  getAssistantSource: (id: string) =>
    request<AssistantSource & { content: string; source_version: string }>(`/assistant/sources/${id}`, schemas.assistantSource),

  /* ---------------- 指标聚合 ---------------- */
  chatRealAgent: (payload: { message: string; session_id?: string | null; version: string; config: RealAgentRuntimeConfig }) =>
    request<RealAgentTurn>('/agent/chat', schemas.realAgent, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getMetrics: () => request<Metrics>('/metrics', schemas.metrics),

  /* ---------------- 受控自适应多轮安全测试（最多 3 轮） ---------------- */
  runAdaptiveTest: (payload: AdaptiveTestRequest) =>
    request<AdaptiveTestResponse>('/agent/adaptive-test', schemas.adaptiveTest, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
}

export function readDashboardSnapshot(): DashboardData | null {
  if (typeof window === 'undefined' || getControlKey() || USE_MOCK) return null
  try {
    const raw = window.localStorage.getItem(DASHBOARD_CACHE_STORAGE)
    if (!raw) return null
    const parsed = schemas.dashboard.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

export function rememberDashboardSnapshot(data: DashboardData): void {
  if (typeof window === 'undefined' || getControlKey() || USE_MOCK) return
  try {
    window.localStorage.setItem(DASHBOARD_CACHE_STORAGE, JSON.stringify(data))
  } catch {
    // Storage can be disabled in privacy mode; the live request still succeeds.
  }
}

export type Api = typeof api
export { API_PREFIX }
