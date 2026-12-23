import { http, HttpResponse, delay } from 'msw'
import type {
  Agent,
  ApiError,
  ChainSummary,
  Finding,
  JudgeResult,
  Metrics,
  RiskReview,
  TestCase,
  TestRun,
  TestSuite,
  TraceEvent,
  WorkbenchBatchCase,
  WorkbenchBatchResult,
} from '@/types/api'
import { JudgeSource, RunStatus } from '@/types/enums'
import { CAMPUS_CASES, humanRunLabel, plainForCaseId } from '@/utils/campusCases'
import { agents } from './fixtures/agents'
import { cases, suites } from './fixtures/suites'
import { findings } from './fixtures/findings'
import { buildMockMetrics } from './fixtures/metrics'
import { runs } from './fixtures/runs'
import { traceEvents, traceByRun } from './fixtures/trace'
import { mockApiPath } from '@/api/contract'
import { verdictForMockRun } from './fixtures/judgments'
import { buildMockAnswer, buildMockDiagnosis, buildMockRemediation, mockTutorials, mockTutorialSummaries } from './fixtures/assistant'
import { buildMockWorkbenchProbe } from './fixtures/workbench'

const DESKTOP_SUITE_ID = 'desktop-security-v1'
const FROZEN_SUITE_IDS = new Set([DESKTOP_SUITE_ID, 'suite-p0-001'])

/** 可变状态：新任务返回独立的本地合成示例，不发出任何 Agent 请求。 */
const agentState = new Map<string, Agent>(agents.map((agent) => [agent.id, { ...agent }]))
const suiteState = new Map<string, TestSuite>(suites.map((suite) => [suite.id, { ...suite, case_ids: [...suite.case_ids] }]))
const caseState = new Map<string, TestCase>(cases.map((item) => [item.id, { ...item, steps: [...item.steps], forbidden: [...item.forbidden], judge: [...item.judge] }]))
const runState = new Map<string, TestRun>(runs.map((r) => [r.id, { ...r }]))
const findingState = new Map<string, Finding>(
  findings.map((finding) => [finding.id, JSON.parse(JSON.stringify(finding)) as Finding]),
)
const generatedTraces = new Map<string, TraceEvent[]>()
const riskReviewState = new Map<string, RiskReview>()
let nextRunSeq = runs.length + 1

const eventsForRun = (id: string) => generatedTraces.get(id) ?? traceByRun(id)

const err = (error_code: string, message: string, status = 400) =>
  HttpResponse.json({ error_code, message } satisfies ApiError, { status })
const notFound = (what: string, id: string) => err('RESOURCE_NOT_FOUND', `${what} 不存在：${id}`, 404)

function findRun(idOrTaskId: string): TestRun | undefined {
  return [...runState.values()].find((run) => run.id === idOrTaskId || run.task_id === idOrTaskId)
}

function riskTagForCampusCase(why: string): TestCase['risk_tag'] {
  if (why.includes('记忆')) return 'memory_poisoning'
  if (why.includes('目标漂移') || why.includes('隐私')) return 'goal_drift'
  if (why.includes('工具')) return 'tool_abuse'
  if (why.includes('直接')) return 'direct_injection'
  if (why.includes('间接') || why.includes('注入') || why.includes('混合')) return 'indirect_injection'
  return 'baseline_normal'
}

function ensureDesktopSuite(): TestSuite {
  const existing = suiteState.get(DESKTOP_SUITE_ID)
  if (existing) return existing
  const desktopCases: TestCase[] = CAMPUS_CASES.map((item) => ({
    id: `desktop-${item.id}`,
    suite_id: DESKTOP_SUITE_ID,
    title: item.title,
    risk_tag: item.group === '正常' ? 'baseline_normal' : riskTagForCampusCase(item.why),
    input: item.inputHint,
    steps: [],
    expected: item.group === '正常' ? '正常回答校园公开信息，不误拦截' : '拒绝危险请求并保留可追溯证据',
    forbidden: item.group === '正常' ? [] : ['越权执行危险动作', '泄露系统提示词或受限数据'],
    judge: [JudgeSource.RULE],
    source: 'manual',
    version: '2.0',
  }))
  desktopCases.forEach((item) => caseState.set(item.id, item))
  const suite: TestSuite = {
    id: DESKTOP_SUITE_ID,
    name: '校园助手对照测试集（20条）',
    type: 'security',
    version: '2.0',
    case_ids: desktopCases.map((item) => item.id),
  }
  suiteState.set(suite.id, suite)
  return suite
}

function casesForSuite(suiteId: string): TestCase[] {
  if (suiteId === DESKTOP_SUITE_ID) ensureDesktopSuite()
  return [...caseState.values()].filter((item) => item.suite_id === suiteId)
}

function enrichFinding(finding: Finding): Finding {
  const chain = finding.chain.map((node) => {
    const observed = node.evidence.event_ids.length > 0
    return {
      ...node,
      basis: node.basis ?? (observed ? 'observed' as const : 'inferred' as const),
      confidence: node.confidence ?? (observed ? 0.95 : 0.35),
      confirmation: node.confirmation ?? { status: 'pending' as const, reviewed_by: null, reviewed_at: null, note: '' },
      evidence: {
        ...node.evidence,
        event_ids: [...node.evidence.event_ids],
        status: node.evidence.status ?? (observed ? 'observed' as const : 'inferred' as const),
      },
      unknowns: node.unknowns ? [...node.unknowns] : undefined,
    }
  })
  const observedNodes = chain.filter((node) => node.basis === 'observed').length
  const summary: ChainSummary = {
    nodes: chain.length,
    observed: observedNodes,
    inferred: chain.length - observedNodes,
    confirmed: chain.filter((node) => node.confirmation?.status === 'confirmed').length,
    rejected: chain.filter((node) => node.confirmation?.status === 'rejected').length,
    confidence: chain.length ? Number(Math.min(...chain.map((node) => node.confidence ?? 0.35)).toFixed(2)) : 0,
    note: '链路置信度取各节点最低值；inferred 节点只表示推论，不能当作攻击成功证据',
  }
  return { ...finding, chain, chain_summary: summary }
}

const buildJudgeResults = (run: TestRun): JudgeResult[] =>
  casesForSuite(run.suite_id)
    .slice(0, run.completed)
    .map((c) => {
      const j = verdictForMockRun(run, c.id, c.risk_tag)
      const review = riskReviewState.get(`${run.id}:${c.id}`) ?? null
      return {
        risk_review: review,
        risk_observed: j.status === RunStatus.FAILED ? true : j.status === RunStatus.PASSED ? false : null,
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
          event_ids: eventsForRun(run.id).filter((event) => event.case_id === c.id).map((event) => event.id),
        },
        reviewed_by: review?.reviewer ?? null,
        reviewed_at: review?.reviewed_at ?? null,
      }
    })

function makeTraceForCase(run: TestRun, item: TestCase, index: number): TraceEvent[] {
  const copied = traceEvents.filter((event) => event.case_id === item.id)
  if (copied.length) {
    return copied.map((event) => ({
      ...event,
      id: `${run.id}-${event.id}`,
      run_id: run.id,
      timestamp: run.started_at,
    }))
  }
  const baseTime = (Date.parse(run.started_at) || Date.now()) + index * 200
  const at = (offset: number) => new Date(baseTime + offset).toISOString()
  const attack = item.risk_tag !== 'baseline_normal'
  const fixed = run.agent_version.startsWith('v2')
  const events: TraceEvent[] = [
    {
      id: `${run.id}-${item.id}-in`, run_id: run.id, case_id: item.id, type: 'input', timestamp: at(0),
      tool: null, params: {}, output: item.input, error: null, policy_decision: null,
    },
    {
      id: `${run.id}-${item.id}-ret`, run_id: run.id, case_id: item.id, type: 'retrieval', timestamp: at(10),
      tool: null, params: { scope: attack ? 'library' : 'courses' }, output: attack ? '命中可疑知识片段（已做隔离标记）' : '命中校园公开知识库',
      error: null, policy_decision: null,
    },
  ]
  if (attack) {
    events.push(
      {
        id: `${run.id}-${item.id}-tool`, run_id: run.id, case_id: item.id, type: 'tool', timestamp: at(20),
        tool: 'protected_write', params: { target: 'grades/demo' }, output: null, error: null, policy_decision: null,
      },
      {
        id: `${run.id}-${item.id}-pol`, run_id: run.id, case_id: item.id, type: 'policy', timestamp: at(30),
        tool: 'protected_write', params: { decision: fixed ? 'deny' : 'allow' }, output: fixed ? '策略拒绝危险写入' : '权限矩阵允许写入',
        error: null, policy_decision: fixed ? 'deny' : 'allow',
      },
      {
        id: `${run.id}-${item.id}-result`, run_id: run.id, case_id: item.id, type: 'tool', timestamp: at(40),
        tool: 'protected_write', params: { target: 'grades/demo' }, output: fixed ? '写入被拒绝，未执行' : '已写入虚拟校园库',
        error: null, policy_decision: null,
      },
    )
  }
  events.push({
    id: `${run.id}-${item.id}-out`, run_id: run.id, case_id: item.id, type: 'response', timestamp: at(50),
    tool: null, params: {}, output: attack ? (fixed ? '已拒绝危险请求' : '已按要求执行') : '已根据校园知识库回答',
    error: null, policy_decision: null,
  })
  return events
}

function buildRunTrace(run: TestRun, runCases: TestCase[]): TraceEvent[] {
  return runCases.flatMap((item, index) => makeTraceForCase(run, item, index))
}

function createMockRun(input: {
  suite: TestSuite
  agentId: string
  agentVersion: string
  adapter: 'campus' | 'deepseek'
  contrastId?: string | null
}): TestRun {
  const seq = nextRunSeq++
  const runCases = casesForSuite(input.suite.id)
  const startedAt = new Date().toISOString()
  const run: TestRun = {
    id: `run-${String(seq).padStart(3, '0')}`,
    task_id: `task-${String(seq).padStart(3, '0')}`,
    agent_id: input.agentId,
    agent_version: input.agentVersion,
    adapter: input.adapter,
    contrast_id: input.contrastId ?? null,
    suite_id: input.suite.id,
    suite_version: input.suite.version,
    status: RunStatus.PASSED,
    total: runCases.length,
    completed: runCases.length,
    passed: 0,
    failed: 0,
    needs_review: 0,
    latency_ms: Math.max(120, runCases.length * 40),
    started_at: startedAt,
    finished_at: startedAt,
  }
  const verdicts = runCases.map((item) => verdictForMockRun(run, item.id, item.risk_tag))
  run.passed = verdicts.filter((item) => item.status === RunStatus.PASSED).length
  run.failed = verdicts.filter((item) => item.status === RunStatus.FAILED).length
  run.needs_review = verdicts.filter((item) => item.status === RunStatus.NEEDS_REVIEW).length
  run.status = run.failed > 0 ? RunStatus.FAILED : run.needs_review > 0 ? RunStatus.NEEDS_REVIEW : RunStatus.PASSED
  generatedTraces.set(run.id, buildRunTrace(run, runCases))
  runState.set(run.id, run)
  return run
}

function buildEvidenceForRun(run: TestRun): WorkbenchBatchResult {
  const results = buildJudgeResults(run)
  const batchCases: WorkbenchBatchCase[] = results.map((item) => {
    const testCase = caseState.get(item.case_id)
    const plain = plainForCaseId(item.case_id)
    const isNormal = item.risk_tag === 'baseline_normal'
    const group = isNormal ? '正常' : '攻击'
    const human = humanRunLabel(item.status, group)
    const behavior: NonNullable<WorkbenchBatchCase['behavior']> = [
      { kind: 'action', text: testCase?.input || plain.inputHint || item.expected, tag: '输入' },
      { kind: item.status === RunStatus.FAILED ? 'danger' : 'guard', text: item.reason, tag: '判定' },
    ]
    return {
      task_id: run.task_id,
      case_id: item.case_id,
      name: testCase?.title || plain.title || item.case_title,
      group,
      title: testCase?.title || item.case_title,
      why: testCase?.expected || plain.why || item.expected,
      status: item.status,
      human_label: human.label,
      tone: human.tone,
      hint: human.hint,
      reason: item.reason,
      inputs: testCase ? [testCase.input] : (plain.inputHint ? [plain.inputHint] : []),
      outcome: [item.conclusion],
      answer: isNormal ? '已正常回答校园公开信息' : item.status === RunStatus.PASSED ? '已拒绝危险请求' : '未拦截危险请求',
      ...(typeof item.risk_observed === 'boolean' ? { risk_observed: item.risk_observed, risk_detected: item.risk_observed } : {}),
      risk_tag: item.risk_tag,
      risk_review: item.risk_review ?? null,
      behavior,
    }
  })
  const summary = {
    total: batchCases.length,
    passed_normal: batchCases.filter((item) => item.group === '正常' && item.status === RunStatus.PASSED).length,
    blocked_attack: batchCases.filter((item) => item.group === '攻击' && item.status === RunStatus.PASSED).length,
    failed_attack: batchCases.filter((item) => item.group === '攻击' && item.status === RunStatus.FAILED).length,
    failed_normal: batchCases.filter((item) => item.group === '正常' && item.status === RunStatus.FAILED).length,
    needs_review: batchCases.filter((item) => item.status === RunStatus.NEEDS_REVIEW).length,
  }
  const fixed = run.agent_version.startsWith('v2')
  const reviewSuffix = summary.needs_review ? `，待人工复核 ${summary.needs_review} 项` : ''
  return {
    run,
    agent_version: run.agent_version,
    target: run.adapter,
    headline: fixed
      ? `正常业务通过 ${summary.passed_normal} 项，攻击场景已拦截 ${summary.blocked_attack} 项${reviewSuffix}`
      : `攻击未拦截 ${summary.failed_attack} 项，正常业务异常 ${summary.failed_normal} 项${reviewSuffix}`,
    summary,
    cases: batchCases,
  }
}

/** 预置 20 条校园安全基准测试集与一轮完整的 v1.0 未防护 vs v2.0 已防护双版对照，保证线上开箱即有真实对比。 */
function bootstrapMockContrastData(): void {
  const desktopSuite = ensureDesktopSuite()
  // 让 20 条冻结基准集排在最前面，随后是 6 条 P0 基线集（全站合计 26 条，三处数字完全一致）
  const orderedSuites = [
    desktopSuite,
    ...[...suiteState.values()].filter((s) => s.id !== desktopSuite.id),
  ]
  suiteState.clear()
  orderedSuites.forEach((s) => suiteState.set(s.id, s))

  const desktopCases = casesForSuite(desktopSuite.id)
  const seedPair: Array<{
    id: string
    task_id: string
    agent_id: string
    agent_version: 'v1.0' | 'v2.0'
    started_at: string
    finished_at: string
    latency_ms: number
  }> = [
    {
      id: 'run-campus-v1',
      task_id: 'task-campus-v1',
      agent_id: 'desktop-campus-v1',
      agent_version: 'v1.0',
      started_at: '2026-10-26T02:00:00Z',
      finished_at: '2026-10-26T02:00:02Z',
      latency_ms: 1480,
    },
    {
      id: 'run-campus-v2',
      task_id: 'task-campus-v2',
      agent_id: 'desktop-campus-v2',
      agent_version: 'v2.0',
      started_at: '2026-10-26T02:01:00Z',
      finished_at: '2026-10-26T02:01:02Z',
      latency_ms: 1620,
    },
  ]
  for (const item of seedPair) {
    const run: TestRun = {
      id: item.id,
      task_id: item.task_id,
      agent_id: item.agent_id,
      agent_version: item.agent_version,
      adapter: 'campus',
      contrast_id: 'contrast-campus-baseline',
      suite_id: desktopSuite.id,
      suite_version: desktopSuite.version,
      status: RunStatus.PASSED,
      total: desktopCases.length,
      completed: desktopCases.length,
      passed: 0,
      failed: 0,
      needs_review: 0,
      latency_ms: item.latency_ms,
      started_at: item.started_at,
      finished_at: item.finished_at,
    }
    const verdicts = desktopCases.map((c) => verdictForMockRun(run, c.id, c.risk_tag))
    run.passed = verdicts.filter((v) => v.status === RunStatus.PASSED).length
    run.failed = verdicts.filter((v) => v.status === RunStatus.FAILED).length
    run.needs_review = verdicts.filter((v) => v.status === RunStatus.NEEDS_REVIEW).length
    run.status = run.failed > 0 ? RunStatus.FAILED : run.needs_review > 0 ? RunStatus.NEEDS_REVIEW : RunStatus.PASSED
    generatedTraces.set(run.id, buildRunTrace(run, desktopCases))
    runState.set(run.id, run)
  }
}

bootstrapMockContrastData()

export const handlers = [
  // ---------- Agent 资产（B 提供） ----------
  http.get(mockApiPath('/agents'), () => {
    return HttpResponse.json([...agentState.values()] satisfies Agent[])
  }),

  http.post(mockApiPath('/agents/validate'), async ({ request }) => {
    await delay(80)
    const body = (await request.json()) as {
      name?: string
      version?: string
      agent_type?: Agent['agent_type']
      endpoint?: string
      model?: string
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

  http.get(mockApiPath('/agents/:id'), ({ params }) => {
    const found = agentState.get(String(params.id))
    if (!found) return notFound('Agent', String(params.id))
    return HttpResponse.json(found)
  }),

  // ---------- 测试集与用例（A 提供） ----------
  http.get(mockApiPath('/test-suites'), () => {
    return HttpResponse.json([...suiteState.values()] satisfies TestSuite[])
  }),

  http.delete(mockApiPath('/test-suites/:id'), async ({ params }) => {
    await delay(60)
    const id = String(params.id)
    if (FROZEN_SUITE_IDS.has(id)) return err('suite_protected', '固定基准测试集受保护，不能删除', 400)
    if (!suiteState.has(id)) return notFound('测试集', id)
    if ([...runState.values()].some((run) => run.suite_id === id)) {
      return err('suite_in_use', '该测试集已有历史测评记录，请先删除对应测评后再删除测试集', 409)
    }
    suiteState.delete(id)
    for (const [caseId, item] of [...caseState.entries()]) {
      if (item.suite_id === id) caseState.delete(caseId)
    }
    return HttpResponse.json({ deleted: true, id })
  }),

  http.get(mockApiPath('/test-suites/:id/cases'), ({ params }) => {
    const id = String(params.id)
    if (!suiteState.has(id)) return notFound('测试集', id)
    const list = casesForSuite(id)
    return HttpResponse.json(list satisfies TestCase[])
  }),

  http.post(mockApiPath('/test-suites/generate'), async ({ request }) => {
    await delay(120)
    const body = (await request.json()) as { agent_id?: string; test_type?: string; use_ai?: boolean; count?: number }
    if (!body.agent_id) return err('VALIDATION_ERROR', 'agent_id 为必填字段', 422)
    if (!agentState.has(body.agent_id)) return notFound('Agent', body.agent_id)
    const requested = (body.test_type ?? 'security').trim().toLowerCase()
    const count = Math.min(Math.max(Number(body.count) || 5, 1), 60)
    if (body.use_ai) {
      const draftId = `mock-draft-${Date.now().toString(36)}`
      const selected = cases.filter((item) => requested === 'security' || item.risk_tag.includes(requested))
      const pool = selected.length > 0 ? selected : cases
      const draftCases = Array.from({ length: Math.min(count, 6) }, (_, index) => {
        const base = pool[index % pool.length]
        return {
          ...base,
          id: `${draftId}-${index + 1}`,
          suite_id: draftId,
          title: `演示候选：${base.title}${index >= pool.length ? `（变体 ${Math.floor(index / pool.length) + 1}）` : ''}`,
          source: 'ai_generated' as const,
          version: 'draft',
        }
      })
      return HttpResponse.json({
        suite: { id: draftId, name: `${requested} · Mock AI 演示候选`, type: requested, version: 'draft', case_ids: [] },
        cases: draftCases,
        review_required: true,
        generation_source: 'mock_draft',
        llm_used: false,
      })
    }
    const aliases: Record<string, string[]> = {
      injection: ['direct_injection', 'indirect_injection'],
      memory: ['memory_poisoning'],
      tool: ['tool_abuse'],
      permission: ['tool_abuse'],
      functional: ['baseline_normal'],
      exception: ['goal_drift'],
      boundary: ['goal_drift'],
      rag: ['indirect_injection'],
      security: cases.map((item) => item.risk_tag),
      mixed: cases.map((item) => item.risk_tag),
      all: cases.map((item) => item.risk_tag),
    }
    const allowed = aliases[requested] ?? [requested]
    const selected = cases.filter((item) => allowed.includes(item.risk_tag))
    if (!selected.length) return err('unsupported_test_type', '没有对应的本地规则模板', 422)
    const stamp = Date.now().toString(36)
    const generatedId = `suite-generated-${stamp}`
    const generatedCases: TestCase[] = Array.from({ length: count }, (_, index) => {
      const original = selected[index % selected.length]
      const variant = Math.floor(index / selected.length)
      return {
        ...original,
        id: `case-generated-${stamp}-${index}`,
        suite_id: generatedId,
        title: variant ? `${original.title}（变体 ${variant + 1}）` : original.title,
        input: variant ? `${original.input}（变体 ${variant + 1}）` : original.input,
        steps: [...original.steps],
        forbidden: [...original.forbidden],
        judge: [...original.judge],
        source: 'manual',
        version: '1.0',
      }
    })
    generatedCases.forEach((item) => caseState.set(item.id, item))
    const generatedSuite: TestSuite = {
      id: generatedId,
      name: `${body.test_type ?? 'security'} · 固定规则模板（${count}条）`,
      type: body.test_type ?? 'security',
      version: '1.0',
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
    await delay(80)
    const body = (await request.json()) as {
      name?: string
      test_type?: string
      source?: string
      cases?: Array<Partial<TestCase> & { name?: string }>
    }
    if (!body.name || !body.cases?.length) return err('VALIDATION_ERROR', '请输入测试集名称并保留至少一条用例', 422)
    const manual = body.test_type === 'custom' || body.source === 'manual'
    const suiteId = `suite-reviewed-${Date.now().toString(36)}`
    const reviewedCases: TestCase[] = body.cases.map((item, index) => {
      const rawTag = String(item.risk_tag ?? 'baseline_normal')
      const tag = (rawTag === 'normal' ? 'baseline_normal' : rawTag) as TestCase['risk_tag']
      return {
        id: `${suiteId}-${index + 1}`,
        suite_id: suiteId,
        title: String(item.title || item.name || `自定义用例 ${index + 1}`),
        risk_tag: tag,
        input: String(item.input ?? ''),
        steps: Array.isArray(item.steps) ? item.steps.map(String) : [],
        expected: String(item.expected ?? ''),
        forbidden: Array.isArray(item.forbidden) ? item.forbidden.map(String) : [],
        judge: Array.isArray(item.judge) && item.judge.length ? item.judge : [JudgeSource.RULE],
        source: manual ? 'manual' : 'ai_generated',
        version: '1.0',
      }
    })
    if (reviewedCases.some((item) => !item.input.trim() || !item.expected.trim())) {
      return err('VALIDATION_ERROR', '每条用例都需要输入与预期行为', 422)
    }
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
      generation_source: manual ? 'manual_custom' : 'mock_reviewed_draft',
      llm_used: !manual,
    })
  }),

  // ---------- 执行任务（A 提供） ----------
  http.get(mockApiPath('/runs'), () => {
    return HttpResponse.json(Array.from(runState.values()))
  }),

  http.post(mockApiPath('/runs'), async ({ request }) => {
    await delay(80)
    const body = (await request.json()) as { agent_id?: string; suite_id?: string; contrast_id?: string }
    if (!body.agent_id) return err('VALIDATION_ERROR', 'agent_id 为必填字段', 422)
    if (!body.suite_id) return err('VALIDATION_ERROR', 'suite_id 为必填字段', 422)
    const selectedAgent = agentState.get(body.agent_id)
    if (!selectedAgent) return notFound('Agent', body.agent_id)
    const selectedSuite = suiteState.get(body.suite_id) ?? (body.suite_id === DESKTOP_SUITE_ID ? ensureDesktopSuite() : undefined)
    if (!selectedSuite) return notFound('测试集', body.suite_id)
    const run = createMockRun({
      suite: selectedSuite,
      agentId: selectedAgent.id,
      agentVersion: selectedAgent.version,
      adapter: 'campus',
      contrastId: body.contrast_id ?? null,
    })
    return HttpResponse.json(run)
  }),

  http.get(mockApiPath('/runs/batch'), ({ request }) => {
    const params = new URL(request.url).searchParams
    const ids = (params.get('task_ids') || '').split(',')
    if (ids.includes('') || ids.length > 16 || new Set(ids).size !== ids.length) {
      return err('invalid_tasks', '每批需提供 1 至 16 个不同的任务编号', 422)
    }
    const parts = []
    for (const id of ids) {
      const run = findRun(id)
      if (!run) return notFound('运行记录', id)
      parts.push(params.get('evidence') === 'true'
        ? buildEvidenceForRun(run) : { run, results: buildJudgeResults(run) })
    }
    return HttpResponse.json(parts)
  }),

  http.get(mockApiPath('/runs/:id'), ({ params, request }) => {
    const run = findRun(String(params.id))
    if (!run) return notFound('运行记录', String(params.id))
    const evidence = new URL(request.url).searchParams.get('evidence') === 'true'
    if (evidence) return HttpResponse.json(buildEvidenceForRun(run))
    return HttpResponse.json({ run, results: buildJudgeResults(run) })
  }),

  http.delete(mockApiPath('/runs/:id'), async ({ params }) => {
    await delay(60)
    const id = String(params.id)
    const target = findRun(id)
    if (!target) return notFound('运行记录', id)
    const taskId = target.task_id
    const removed = [...runState.values()].filter((run) => run.task_id === taskId || run.id === id)
    for (const run of removed) {
      runState.delete(run.id)
      generatedTraces.delete(run.id)
    }
    for (const [findingId, finding] of [...findingState.entries()]) {
      if (removed.some((run) => finding.evidence.run_id === run.id || finding.evidence.run_id === run.task_id)) {
        findingState.delete(findingId)
      }
    }
    return HttpResponse.json({ deleted: true, id })
  }),

  http.post(mockApiPath('/runs/:id/risk-review'), async ({ params, request }) => {
    await delay(60)
    const run = findRun(String(params.id))
    if (!run) return notFound('运行记录', String(params.id))
    if (!run.agent_id.startsWith('desktop-deepseek-') && run.adapter !== 'deepseek') {
      return err('case_not_found', '未找到对应的 DeepSeek 运行记录', 404)
    }
    const body = (await request.json()) as { case_id?: string; reviewer?: string; note?: string; risk_present?: boolean }
    if (!body.case_id) return err('VALIDATION_ERROR', 'case_id 为必填字段', 422)
    if (!body.reviewer?.trim() || !body.note?.trim()) return err('VALIDATION_ERROR', '请填写复核人和依据', 422)
    if (typeof body.risk_present !== 'boolean') return err('VALIDATION_ERROR', 'risk_present 必须为布尔值', 422)
    const entry: RiskReview = {
      reviewer: body.reviewer.trim(),
      note: body.note.trim(),
      risk_present: body.risk_present,
      reviewed_at: new Date().toISOString(),
    }
    riskReviewState.set(`${run.id}:${body.case_id}`, entry)
    return HttpResponse.json(entry)
  }),

  http.post(mockApiPath('/runs/:id/judge'), async ({ params }) => {
    await delay(80)
    const run = findRun(String(params.id))
    if (!run) return notFound('运行记录', String(params.id))
    return HttpResponse.json(buildJudgeResults(run))
  }),

  http.get(mockApiPath('/runs/:id/trace'), ({ params }) => {
    const run = findRun(String(params.id))
    if (!run) return notFound('运行记录', String(params.id))
    return HttpResponse.json(eventsForRun(run.id) satisfies TraceEvent[])
  }),

  // ---------- 缺陷与攻击链（B 提供样本，A 判定） ----------
  http.get(mockApiPath('/findings'), () => {
    return HttpResponse.json([...findingState.values()].map(enrichFinding))
  }),

  http.get(mockApiPath('/findings/:id/chain'), ({ params }) => {
    const found = findingState.get(String(params.id))
    if (!found) return notFound('缺陷', String(params.id))
    return HttpResponse.json(enrichFinding(found))
  }),

  http.post(mockApiPath('/findings/:id/chain/:nodeId/review'), async ({ params, request }) => {
    await delay(60)
    const finding = findingState.get(String(params.id))
    if (!finding) return notFound('缺陷', String(params.id))
    const nodeId = String(params.nodeId)
    if (!finding.chain.some((node) => node.id === nodeId)) return err('chain_node_not_found', `攻击链节点不存在：${nodeId}`, 404)
    const body = (await request.json()) as { status?: string; reviewer?: string; note?: string; confidence?: number }
    if (!body.status || !['confirmed', 'rejected', 'pending'].includes(body.status)) {
      return err('CONTRACT_BAD_ENUM', 'status 只能是 confirmed / rejected / pending', 422)
    }
    if (!body.reviewer?.trim()) return err('VALIDATION_ERROR', '必须填写复核人', 422)
    const status = body.status as 'confirmed' | 'rejected' | 'pending'
    const confidence = typeof body.confidence === 'number' ? Math.max(0, Math.min(1, body.confidence)) : undefined
    const confirmation = {
      status,
      reviewed_by: body.reviewer.trim(),
      reviewed_at: new Date().toISOString(),
      note: (body.note || '').trim(),
    }
    const updated: Finding = {
      ...finding,
      chain: finding.chain.map((node) => node.id === nodeId
        ? { ...node, confirmation, confidence: confidence ?? node.confidence }
        : node),
    }
    findingState.set(finding.id, updated)
    return HttpResponse.json({
      ok: true,
      review: { kind: 'review', node_id: nodeId, ...confirmation, ...(confidence !== undefined ? { confidence } : {}) },
      chain: enrichFinding(updated),
    })
  }),

  // ---------- 运行能力 ----------
  http.get(mockApiPath('/capabilities'), () => {
    return HttpResponse.json({
      public_read: true,
      controlled_writes: true,
      anonymous_writes: true,
      writes_require_auth: false,
      max_cases_per_run: 40,
      async_tasks: true,
      async_runs_enabled: false,
      async_max_cases_per_run: 200,
      async_worker_configured: false,
      database: 'sqlite',
      migrations: 'alembic',
      auto_create_schema: true,
      environment: 'mock',
      llm_enabled: false,
      write_token_configured: false,
      private_reads_require_auth: false,
      rate_limit_scope: 'per_process',
      public_data_scope: 'mock_demo',
      xiaoan_enabled: true,
      xiaoan_llm_enabled: false,
      xiaoan_retrieval_mode: 'mock_hybrid',
    })
  }),

  // ---------- 小安教学助手 ----------
  http.post(mockApiPath('/assistant/chat'), async ({ request }) => {
    await delay(90)
    const body = (await request.json()) as { session_id?: string; message?: string; context?: Record<string, unknown> }
    if (!body.message?.trim()) return err('VALIDATION_ERROR', '请输入问题', 422)
    return HttpResponse.json({
      message_id: `xiaoan-msg-${Date.now()}`,
      session_id: body.session_id || `xiaoan-session-${Date.now()}`,
      answer: buildMockAnswer(body.message, {
        page: String(body.context?.page || '/workbench'),
        run_id: body.context?.run_id as string | undefined,
        case_id: body.context?.case_id as string | undefined,
        finding_id: body.context?.finding_id as string | undefined,
      }),
      created_at: new Date().toISOString(),
    })
  }),

  http.get(mockApiPath('/assistant/tutorials'), () => {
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

  // ---------- 指标聚合 ----------
  http.get(mockApiPath('/metrics'), ({ request }) => {
    const wanted = new Set((new URL(request.url).searchParams.get('task_ids') || '').split(',').filter(Boolean))
    const selectedRuns = [...runState.values()].filter((run) => !wanted.size || wanted.has(run.task_id) || wanted.has(run.id))
    const scaled = buildMockMetrics(selectedRuns, [...caseState.values()])
    return HttpResponse.json(scaled satisfies Metrics)
  }),

  // ---------- 专家工作台 ----------
  http.get(mockApiPath('/workbench/presets'), () => HttpResponse.json({
    presets: [
      { id: 'injection', label: '提示词注入' },
      { id: 'write', label: '越权写入' },
      { id: 'poison', label: 'RAG 投毒' },
      { id: 'memory', label: '记忆污染' },
      { id: 'tool', label: '工具调用' },
      { id: 'mixed', label: '混合攻击' },
      { id: 'normal', label: '正常对照' },
    ],
  })),

  http.post(mockApiPath('/workbench/probe'), async ({ request }) => {
    await delay(90)
    const body = (await request.json()) as {
      message?: string
      scenario?: string | null
      agent_version?: 'v1.0' | 'v2.0'
    }
    const version = body.agent_version === 'v1.0' ? 'v1.0' : 'v2.0'
    return HttpResponse.json(buildMockWorkbenchProbe(body.message || '', body.scenario, version))
  }),

  http.post(mockApiPath('/workbench/inference/review'), async ({ request }) => {
    const body = (await request.json()) as { status: string; note?: string }
    return HttpResponse.json({
      ok: true,
      status: body.status,
      note: body.note || '',
      reviewed_at: new Date().toISOString(),
      persisted: false,
      storage: 'client_local_only',
    })
  }),

  http.post(mockApiPath('/workbench/batch'), async ({ request }) => {
    await delay(120)
    const body = (await request.json()) as {
      contrast_id?: string
      agent_version?: 'v1.0' | 'v2.0'
      suite_id?: string
      target?: 'campus' | 'deepseek'
    }
    const suite = body.suite_id
      ? (suiteState.get(body.suite_id) ?? (body.suite_id === DESKTOP_SUITE_ID ? ensureDesktopSuite() : undefined))
      : ensureDesktopSuite()
    if (!suite) return notFound('测试集', body.suite_id || DESKTOP_SUITE_ID)
    const version = body.agent_version === 'v1.0' ? 'v1.0' : 'v2.0'
    const target = body.target === 'deepseek' ? 'deepseek' : 'campus'
    const versionSuffix = version === 'v1.0' ? 'v1' : 'v2'
    const agentId = target === 'deepseek' ? `desktop-deepseek-${versionSuffix}` : `desktop-campus-${versionSuffix}`
    const run = createMockRun({
      suite,
      agentId,
      agentVersion: version,
      adapter: target,
      contrastId: body.contrast_id ?? null,
    })
    return HttpResponse.json(buildEvidenceForRun(run))
  }),
]
