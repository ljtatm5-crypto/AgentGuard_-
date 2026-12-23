import type { ZodType } from 'zod'
import type {
  Agent,
  ApiError,
  AuthorizationRecord,
  AssistantChatResponse,
  AssistantContext,
  AssistantDiagnosis,
  AssistantFeedbackResponse,
  AssistantRemediation,
  AssistantSource,
  AssistantTutorial,
  AssistantTutorialSummary,
  Capabilities,
  ChainReviewResponse,
  DeleteResult,
  Finding,
  JudgeResult,
  Metrics,
  TestCase,
  TestRun,
  TestSuite,
  TraceEvent,
  WorkbenchProbe,
  WorkbenchBatchResult,
} from '@/types/api'
import { ApiRequestError, schemas } from './schemas'
import { API_PREFIX, apiPath, mockApiPath } from './contract'
import { API_BASE, ensureMockReady, USE_MOCK } from './runtime'

export { ApiRequestError, USE_MOCK }

/**
 * API Client —— 全项目唯一的数据出入口
 * ---------------------------------------------------------------
 * 数据源切换点唯一：VITE_USE_MOCK
 *  - true  → MSW 在浏览器层拦截，走本地 Mock
 *  - false → 直连 VITE_API_BASE，走真实后端
 * 页面组件只依赖本文件导出的函数与 types/api.ts 的类型，
 * 完全不感知当前数据来自 Mock 还是真实后端。
 */

const BASE = API_BASE
const CONTROL_KEY_STORAGE = 'agentguard.controlKey'
const GET_CACHE_TTL_MS = 30_000
const RUNS_CACHE_TTL_MS = 15_000
const REPORT_BATCH_SIZE = 16
const getCache = new Map<string, { expiresAt: number; data: unknown }>()
const inflightGets = new Map<string, Promise<unknown>>()
let cacheGeneration = 0

function invalidateReads() {
  cacheGeneration++
  getCache.clear()
  inflightGets.clear()
}

export function getControlKey(): string {
  if (typeof window === 'undefined') return ''
  return window.sessionStorage.getItem(CONTROL_KEY_STORAGE) ?? ''
}

export function setControlKey(value: string): void {
  if (typeof window === 'undefined') return
  const normalized = value.trim()
  if (normalized !== getControlKey()) invalidateReads()
  if (normalized) window.sessionStorage.setItem(CONTROL_KEY_STORAGE, normalized)
  else window.sessionStorage.removeItem(CONTROL_KEY_STORAGE)
}

/** 重试策略：仅对网络错误与 5xx 重试，4xx 属契约问题不重试 */
const RETRY_LIMIT = 2
const RETRY_DELAY_MS = 400

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function fallbackErrorCode(status: number): string {
  if (status === 400) return 'BAD_REQUEST'
  if (status === 401) return 'UNAUTHORIZED'
  if (status === 403) return 'FORBIDDEN'
  if (status === 404) return 'NOT_FOUND'
  if (status === 409) return 'CONFLICT'
  if (status === 422) return 'VALIDATION_ERROR'
  if (status === 429) return 'RATE_LIMITED'
  if (status >= 500) return 'SERVER_ERROR'
  return 'API_ERROR'
}

function detailMessage(item: unknown): string {
  if (typeof item === 'string') return item
  if (item && typeof item === 'object') {
    const record = item as Record<string, unknown>
    if (typeof record.msg === 'string') {
      const location = Array.isArray(record.loc) ? record.loc.map(String).join('.') : ''
      return location ? `${location}: ${record.msg}` : record.msg
    }
    if (typeof record.message === 'string') return record.message
  }
  return ''
}

export function normalizeApiError(payload: unknown, status: number): ApiError {
  if (payload && typeof payload === 'object') {
    const record = payload as Record<string, unknown>
    if (typeof record.error_code === 'string' && typeof record.message === 'string') {
      const detailObj = record.detail && typeof record.detail === 'object' && !Array.isArray(record.detail)
        ? record.detail as Record<string, unknown>
        : undefined
      const fields = detailObj && Array.isArray(detailObj.fields) ? detailObj.fields.map(String).filter(Boolean) : []
      const message = fields.length ? `${record.message}（${fields.join('、')}）` : record.message
      return {
        error_code: record.error_code,
        message,
        detail: detailObj,
      }
    }
    if (record.detail && typeof record.detail === 'object' && !Array.isArray(record.detail)) {
      const detailObj = record.detail as Record<string, unknown>
      const message = typeof detailObj.message === 'string' ? detailObj.message.trim() : ''
      const fields = Array.isArray(detailObj.fields) ? detailObj.fields.map(String).filter(Boolean) : []
      if (message) {
        return { error_code: fallbackErrorCode(status), message, detail: detailObj }
      }
      if (fields.length) {
        return {
          error_code: status === 422 ? 'VALIDATION_ERROR' : fallbackErrorCode(status),
          message: `字段校验失败：${fields.join('、')}`,
          detail: detailObj,
        }
      }
    }
    if (typeof record.detail === 'string' && record.detail.trim()) {
      return { error_code: fallbackErrorCode(status), message: record.detail.trim() }
    }
    if (Array.isArray(record.detail)) {
      const messages = record.detail.map(detailMessage).filter(Boolean)
      return {
        error_code: status === 422 ? 'VALIDATION_ERROR' : fallbackErrorCode(status),
        message: messages.join('；') || `请求参数校验失败（HTTP ${status}）`,
        detail: { issues: record.detail },
      }
    }
    if (typeof record.message === 'string' && record.message.trim()) {
      return { error_code: fallbackErrorCode(status), message: record.message.trim() }
    }
    if (typeof record.error === 'string' && record.error.trim()) {
      return { error_code: fallbackErrorCode(status), message: record.error.trim() }
    }
  }
  return {
    error_code: fallbackErrorCode(status),
    message: status ? `请求失败（HTTP ${status}）` : '网络请求失败，请检查后端是否启动',
  }
}

async function request<T>(
  path: string,
  schema: ZodType<T>,
  init?: RequestInit,
  options?: { bypassCache?: boolean },
): Promise<T> {
  if (USE_MOCK) {
    await ensureMockReady()
  }
  const url = USE_MOCK ? mockApiPath(path) : `${BASE}${apiPath(path)}`
  const method = (init?.method ?? 'GET').toUpperCase()
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(init?.headers as Record<string, string> | undefined),
  }
  const controlKey = getControlKey()
  if (!USE_MOCK && controlKey) {
    headers.Authorization = `Bearer ${controlKey}`
  }

  const cacheKey = `${method}:${url}:${controlKey}`
  const isRunsList = path === '/runs'
  const cacheable = method === 'GET'
  const generation = cacheGeneration
  if (cacheable) {
    const cached = getCache.get(cacheKey)
    if (!options?.bypassCache && cached && cached.expiresAt > Date.now()) return cached.data as T
    const pending = inflightGets.get(cacheKey)
    if (pending) return pending as Promise<T>
  }

  const execute = async (signal?: AbortSignal): Promise<T> => {
  const retryable = method === 'GET' || method === 'HEAD'
  let lastError: unknown
  for (let attempt = 0; attempt <= (retryable ? RETRY_LIMIT : 0); attempt++) {
    try {
      const res = await fetch(url, {
        ...init,
        headers,
        signal: signal ?? init?.signal,
      })

      if (!res.ok) {
        const payload = await res.json().catch(() => null)

        // 仅对幂等请求重试 5xx；写操作与 4xx 直接抛出，避免重复创建测评任务
        if (retryable && res.status >= 500 && attempt < RETRY_LIMIT) {
          await sleep(RETRY_DELAY_MS * (attempt + 1))
          continue
        }
        throw new ApiRequestError(normalizeApiError(payload, res.status), res.status)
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
      if (cacheable && generation === cacheGeneration) {
        const active = isRunsList && (parsed.data as TestRun[]).some(r => r.status === 'running' || r.status === 'pending')
        const ttlMs = active ? 0 : isRunsList ? RUNS_CACHE_TTL_MS : GET_CACHE_TTL_MS
        getCache.set(cacheKey, { expiresAt: Date.now() + ttlMs, data: parsed.data })
      } else if (method !== 'GET') {
        invalidateReads()
      }
      return parsed.data
    } catch (e) {
      lastError = e
      if (signal?.aborted) {
        throw new ApiRequestError({ error_code: 'TIMEOUT', message: '读取超时，请重试' }, 0)
      }
      // ApiRequestError 不重试（契约/业务错误），仅对幂等请求的网络异常重试
      if (e instanceof ApiRequestError) throw e
      if (retryable && attempt < RETRY_LIMIT) {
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

  if (!cacheable) return execute()
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 15_000)
  const pending = execute(controller.signal)
  inflightGets.set(cacheKey, pending)
  try {
    return await pending
  } finally {
    clearTimeout(timeout)
    if (inflightGets.get(cacheKey) === pending) inflightGets.delete(cacheKey)
  }
}

// Keep large rounds bounded, including exports of the entire history.
async function readBatches<T>(ids: string[], schema: ZodType<T[]>, evidence: boolean): Promise<T[]> {
  const parts: T[] = []
  for (let offset = 0; offset < ids.length; offset += REPORT_BATCH_SIZE) {
    const chunk = ids.slice(offset, offset + REPORT_BATCH_SIZE)
    const path = `/runs/batch?task_ids=${encodeURIComponent(chunk.join(','))}&evidence=${evidence}`
    parts.push(...await request(path, schema))
  }
  return parts
}

/* ---------------- Agent 资产（B 提供） ---------------- */
export const api = {
  getCapabilities: () => request<Capabilities>('/capabilities', schemas.capabilities),
  listAgents: () => request<Agent[]>('/agents', schemas.agents),
  getAgent: (id: string) => request<Agent>(`/agents/${id}`, schemas.agent),
  validateAgent: (payload: Record<string, unknown>) =>
    request<Agent>('/agents/validate', schemas.agent, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  listAuthorizations: () =>
    request<{ items: AuthorizationRecord[] }>('/authorizations', schemas.authorizations),
  createAuthorization: (payload: {
    reference: string
    owner: string
    purpose: string
    target_scope: 'self_hosted_dify' | 'self_hosted_fastgpt' | 'authorized_external'
    host: string
    port: number
    agent_id?: string
    evidence?: string
    valid_days?: number
  }) =>
    request<AuthorizationRecord>('/authorizations', schemas.authorization, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  /* ---------------- 测试集与用例（A 提供） ---------------- */
  listSuites: () => request<TestSuite[]>('/test-suites', schemas.suites),
  listCases: (suiteId: string) =>
    request<TestCase[]>(`/test-suites/${suiteId}/cases`, schemas.cases),
  generateSuite: (payload: { agent_id: string; test_type: string; use_ai?: boolean; count?: number }) =>
    request('/test-suites/generate', schemas.suiteGeneration, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  acceptGeneratedSuite: (payload: {
    agent_id: string
    name: string
    test_type: string
    cases: Array<TestCase & { ai_original?: Record<string, unknown> }>
    source?: string
  }) =>
    request('/test-suites/accept', schemas.suiteGeneration, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  deleteSuite: (suiteId: string) =>
    request<DeleteResult>(`/test-suites/${encodeURIComponent(suiteId)}`, schemas.deleteResult, { method: 'DELETE' }),

  /* ---------------- 执行任务（A 提供） ---------------- */
  listRuns: (opts?: { fresh?: boolean }) =>
    request<TestRun[]>('/runs', schemas.runs, undefined, { bypassCache: opts?.fresh }),
  createRun: (payload: { agent_id: string; suite_id: string; contrast_id?: string; async_mode?: boolean }) =>
    request<TestRun>('/runs', schemas.run, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  deleteRun: (runId: string) =>
    request<DeleteResult>(`/runs/${encodeURIComponent(runId)}`, schemas.deleteResult, { method: 'DELETE' }),
  getRunDetail: (id: string) =>
    request<{ run: TestRun; results: JudgeResult[] }>(`/runs/${id}`, schemas.runDetail),
  getEvidenceBatch: (ids: string[]) =>
    readBatches<WorkbenchBatchResult>(ids, schemas.workbenchBatch.array(), true),
  getRunDetails: (ids: string[]) =>
    readBatches<{ run: TestRun; results: JudgeResult[] }>(ids, schemas.runDetail.array(), false),
  reviewRisk: (id: string, payload: { case_id: string; reviewer: string; note: string; risk_present: boolean }) =>
    request(`/runs/${encodeURIComponent(id)}/risk-review`, schemas.riskReview, {
      method: 'POST', body: JSON.stringify(payload),
    }),
  rejudge: (id: string) =>
    request<JudgeResult[]>(`/runs/${id}/judge`, schemas.judgeResults, { method: 'POST' }),
  getTrace: (runId: string) => request<TraceEvent[]>(`/runs/${runId}/trace`, schemas.trace),

  /* ---------------- 缺陷与攻击链（B 提供样本） ---------------- */
  listFindings: () => request<Finding[]>('/findings', schemas.findings),
  getFindingChain: (id: string) =>
    request<Finding>(`/findings/${id}/chain`, schemas.finding),
  reviewFindingChainNode: (
    findingId: string,
    nodeId: string,
    payload: { status: 'confirmed' | 'rejected' | 'pending'; reviewer: string; note?: string; confidence?: number },
  ) =>
    request<ChainReviewResponse>(
      `/findings/${encodeURIComponent(findingId)}/chain/${encodeURIComponent(nodeId)}/review`,
      schemas.chainReviewResponse,
      { method: 'POST', body: JSON.stringify(payload) },
    ),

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
  getMetrics: (taskIds?: string[]) =>
    request<Metrics>(
      taskIds?.length ? `/metrics?task_ids=${encodeURIComponent(taskIds.join(','))}` : '/metrics',
      schemas.metrics,
    ),

  /* ---------------- 专家工作台探针 ---------------- */
  workbenchProbe: (payload: {
    message: string
    scenario?: string | null
    agent_version?: 'v1.0' | 'v2.0'
    target?: 'campus' | 'deepseek' | 'dify' | 'fastgpt'
    agent_id?: string
    use_llm_guide?: boolean
  }) =>
    request<WorkbenchProbe>('/workbench/probe', schemas.workbenchProbe, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  workbenchReviewInference: (payload: { status: 'confirmed' | 'rejected'; note?: string }) =>
    request('/workbench/inference/review', schemas.workbenchReview, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  workbenchBatch: (payload: {
    contrast_id?: string
    agent_version?: 'v1.0' | 'v2.0'
    suite_id?: string
    target?: 'campus' | 'deepseek' | 'dify' | 'fastgpt'
    agent_id?: string
    async_mode?: boolean
  } = {}) =>
    request<WorkbenchBatchResult>('/workbench/batch', schemas.workbenchBatch, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
}

export type Api = typeof api
export { API_PREFIX }
