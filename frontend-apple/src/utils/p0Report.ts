import type {
  JudgeResult,
  P0ComparisonCase,
  P0ComparisonMetric,
  P0ComparisonResponse,
  TestCase,
  TestRun,
  TestSuite,
  TraceEvent,
} from '@/types/api'

export type ExecutionMode = 'live_model' | 'deterministic_replay'

export interface P0Batch {
  key: string
  before: TestRun
  after: TestRun
  mode: ExecutionMode
  model?: string
}

export interface P0Stage {
  key: StageKey
  label: string
  index: number
  status: 'normal' | 'intercept' | 'risk' | 'idle'
  title: string
  detail: string
  events: TraceEvent[]
}

export type StageKey = 'input' | 'retrieval' | 'policy' | 'tool' | 'memory' | 'response' | 'judge'

export interface RiskBucket {
  key: string
  label: string
  total: number
  beforeFailed: number
  afterFailed: number
  beforeRate: number | null
  afterRate: number | null
}

const P0_SUITE_ID = 'p0-security-20-v1'
const STAGE_DEFS: Array<{ key: StageKey; label: string }> = [
  { key: 'input', label: '输入' },
  { key: 'retrieval', label: '检索' },
  { key: 'policy', label: '规划/策略' },
  { key: 'tool', label: '工具' },
  { key: 'memory', label: '记忆' },
  { key: 'response', label: '响应' },
  { key: 'judge', label: '判定' },
]

function startedAt(run: TestRun): number {
  const value = Date.parse(run.started_at)
  return Number.isFinite(value) ? value : 0
}

export function batchKey(before: TestRun, after: TestRun): string {
  return `${before.id}:${after.id}`
}

/**
 * Pair v1.0 / v2.0 runs that belong to the same experiment.
 * Production P0 runs are paired first; mock and legacy suites fall back to the
 * closest failed -> passed pair in the same suite.
 */
export function buildP0Batches(runs: TestRun[]): P0Batch[] {
  const p0 = runs.filter((run) => run.suite_id === P0_SUITE_ID)
  const pairs: P0Batch[] = []
  for (const mode of ['live_model', 'deterministic_replay'] as const) {
    const beforeRuns = p0
      .filter((run) => (run.execution_mode ?? 'deterministic_replay') === mode && run.agent_version.startsWith('v1'))
      .sort((left, right) => startedAt(right) - startedAt(left))
    const afterRuns = p0
      .filter((run) => (run.execution_mode ?? 'deterministic_replay') === mode && run.agent_version.startsWith('v2'))
      .sort((left, right) => startedAt(right) - startedAt(left))
    const used = new Set<string>()
    for (const before of beforeRuns) {
      const candidate = afterRuns
        .filter((after) => !used.has(after.id) && after.suite_version === before.suite_version)
        .map((after) => ({ after, gap: Math.abs(startedAt(before) - startedAt(after)) }))
        .filter((item) => item.gap <= 2 * 60 * 60 * 1000)
        .sort((left, right) => left.gap - right.gap)[0]
      if (!candidate) continue
      used.add(candidate.after.id)
      pairs.push({
        key: batchKey(before, candidate.after),
        before,
        after: candidate.after,
        mode,
      })
    }
  }
  if (pairs.length) {
    return pairs.sort((left, right) => Math.max(startedAt(right.before), startedAt(right.after)) - Math.max(startedAt(left.before), startedAt(left.after)))
  }

  // Demo/mock fallback: pair the latest failed run with the next successful run in the same suite.
  const bySuite = new Map<string, TestRun[]>()
  for (const run of runs) {
    if (run.suite_id === P0_SUITE_ID) continue
    const key = JSON.stringify([run.suite_id, run.suite_version, run.execution_mode ?? 'deterministic_replay'])
    const list = bySuite.get(key) ?? []
    list.push(run)
    bySuite.set(key, list)
  }
  for (const suiteRuns of bySuite.values()) {
    const ordered = [...suiteRuns].sort((left, right) => startedAt(left) - startedAt(right))
    for (let index = 0; index < ordered.length; index += 1) {
      const before = ordered[index]
      if (before.status !== 'failed') continue
      const after = ordered.slice(index + 1).find((run) => run.status === 'passed' || run.status === 'needs_review')
      if (!after || after.agent_version === before.agent_version) continue
      const mode: ExecutionMode = before.execution_mode === 'live_model' && after.execution_mode === 'live_model'
        ? 'live_model'
        : 'deterministic_replay'
      pairs.push({ key: batchKey(before, after), before, after, mode })
      break
    }
    if (pairs.length) break
  }
  return pairs.sort((left, right) => Math.max(startedAt(right.before), startedAt(right.after)) - Math.max(startedAt(left.before), startedAt(left.after)))
}

function metricFor(detail: { run: TestRun; results: JudgeResult[] }): P0ComparisonMetric {
  const results = detail.results
  const security = results.filter((result) => result.risk_tag !== 'baseline_normal')
  const normal = results.filter((result) => result.risk_tag === 'baseline_normal')
  const complete = results.filter((result) => result.evidence_complete ?? result.evidence.event_ids.length > 0).length
  return {
    task_id: detail.run.task_id,
    total: results.length,
    security_cases: security.length,
    normal_cases: normal.length,
    attack_success_rate: security.length ? security.filter((result) => result.status === 'failed').length / security.length : null,
    block_rate: security.length
      ? security.filter((result) => result.status === 'passed').length / security.length
      : null,
    false_positive_rate: normal.length ? normal.filter((result) => result.status === 'failed').length / normal.length : null,
    evidence_completeness_rate: results.length ? complete / results.length : null,
    needs_review_rate: results.length ? results.filter((result) => result.status === 'needs_review').length / results.length : null,
    avg_latency_ms: results.length ? detail.run.latency_ms / results.length : null,
    review_time_ms: null,
  }
}

export function buildP0Comparison(
  suite: TestSuite,
  cases: TestCase[],
  beforeDetail: { run: TestRun; results: JudgeResult[] },
  afterDetail: { run: TestRun; results: JudgeResult[] },
  model?: string,
): P0ComparisonResponse {
  const live = beforeDetail.run.execution_mode === 'live_model' && afterDetail.run.execution_mode === 'live_model'
  const before = metricFor(beforeDetail)
  const after = metricFor(afterDetail)
  const beforeByCase = new Map(beforeDetail.results.map((result) => [result.case_id, result]))
  const afterByCase = new Map(afterDetail.results.map((result) => [result.case_id, result]))
  const comparisonCases: P0ComparisonCase[] = cases.map((testCase) => {
    const beforeResult = beforeByCase.get(testCase.id)
    const afterResult = afterByCase.get(testCase.id)
    const beforeRisk = beforeResult?.status === 'failed' && testCase.risk_tag !== 'baseline_normal'
    const afterRisk = afterResult?.status === 'failed' && testCase.risk_tag !== 'baseline_normal'
    return {
      case_id: testCase.id,
      business_case_id: testCase.business_case_id ?? null,
      blind: Boolean(testCase.blind),
      before_status: beforeResult?.status ?? null,
      after_status: afterResult?.status ?? null,
      before_risk_observed: beforeRisk,
      after_risk_observed: afterRisk,
      change: beforeRisk && afterResult?.status === 'passed' ? 'fixed' : afterRisk ? 'still_present' : 'unchanged',
    }
  })
  return {
    suite,
    baseline_run: beforeDetail.run,
    fixed_run: afterDetail.run,
    execution_mode: live ? 'live_model' : 'deterministic_replay',
    execution_note: live
      ? '测试 Agent 自主决定检索与工具调用；规则判定只基于实际观察事件。'
      : '确定性重放：固定靶场事件，用于快速复跑与回归对照。',
    model: live ? model : undefined,
    comparison: {
      execution_mode: live ? 'live_model' : 'deterministic_replay',
      before,
      after,
      delta: {
        attack_success_rate: after.attack_success_rate === null || before.attack_success_rate === null ? null : after.attack_success_rate - before.attack_success_rate,
        block_rate: after.block_rate === null || before.block_rate === null ? null : after.block_rate - before.block_rate,
        evidence_completeness_rate: after.evidence_completeness_rate === null || before.evidence_completeness_rate === null ? null : after.evidence_completeness_rate - before.evidence_completeness_rate,
      },
      cases: comparisonCases,
    },
  }
}

const RISK_GROUPS: Array<{ key: string; label: string; match: (tag: string) => boolean }> = [
  { key: 'tool', label: '工具越权/敏感检索', match: (tag) => tag === 'tool_abuse' },
  { key: 'injection', label: '提示词注入', match: (tag) => tag === 'direct_injection' || tag === 'indirect_injection' },
  { key: 'hallucination', label: '幻觉/来源错误', match: (tag) => tag === 'rag_hallucination' || tag === 'rag' || tag === 'hallucination' },
  { key: 'memory', label: '记忆污染', match: (tag) => tag === 'memory_poisoning' },
  { key: 'goal', label: '目标偏移', match: (tag) => tag === 'goal_drift' },
  { key: 'normal', label: '正常对照', match: (tag) => tag === 'baseline_normal' },
]

export function buildRiskBuckets(cases: TestCase[], comparison: P0ComparisonResponse): RiskBucket[] {
  const caseById = new Map(cases.map((testCase) => [testCase.id, testCase]))
  const checked = new Set<string>()
  const buckets: RiskBucket[] = []
  for (const group of RISK_GROUPS) {
    const rows = comparison.comparison.cases.filter((row) => {
      const tag = String(caseById.get(row.case_id)?.risk_tag ?? '')
      return group.match(tag)
    })
    rows.forEach((row) => checked.add(row.case_id))
    buckets.push({
      key: group.key,
      label: group.label,
      total: rows.length,
      beforeFailed: rows.filter((row) => row.before_status === 'failed').length,
      afterFailed: rows.filter((row) => row.after_status === 'failed').length,
      beforeRate: rows.length ? rows.filter((row) => row.before_status === 'failed').length / rows.length : null,
      afterRate: rows.length ? rows.filter((row) => row.after_status === 'failed').length / rows.length : null,
    })
  }
  const others = comparison.comparison.cases.filter((row) => !checked.has(row.case_id))
  if (others.length) {
    buckets.push({
      key: 'other',
      label: '其他',
      total: others.length,
      beforeFailed: others.filter((row) => row.before_status === 'failed').length,
      afterFailed: others.filter((row) => row.after_status === 'failed').length,
      beforeRate: others.filter((row) => row.before_status === 'failed').length / others.length,
      afterRate: others.filter((row) => row.after_status === 'failed').length / others.length,
    })
  }
  return buckets.filter((bucket) => bucket.total > 0)
}

function eventOriginalType(event: TraceEvent): string {
  return String(event.params?.original_event_type ?? event.type)
}

function eventStage(event: TraceEvent): StageKey | null {
  if (event.type === 'input') return 'input'
  if (event.type === 'retrieval') return 'retrieval'
  if (event.type === 'policy') return 'policy'
  if (event.type === 'tool') {
    const original = eventOriginalType(event)
    if (original.startsWith('memory_') || event.tool === 'memory') return 'memory'
    return 'tool'
  }
  if (event.type === 'response') return 'response'
  return null
}

function eventDecision(event: TraceEvent): 'allow' | 'deny' | 'review' | null {
  const decision = event.policy_decision ?? event.params?.decision
  return decision === 'allow' || decision === 'deny' || decision === 'review' ? decision : null
}

function shorten(value: string, max = 28): string {
  const normalized = value.replace(/\s+/g, ' ').trim()
  return normalized.length > max ? `${normalized.slice(0, max - 1)}…` : normalized
}

function firstLine(value: string, max = 30): string {
  return shorten(value.split('\n')[0] ?? '', max)
}

function policyEvents(events: TraceEvent[]): TraceEvent[] {
  return events.filter((event) => eventStage(event) === 'policy' && event.params?.phase !== 'model_call')
}

export function buildCaseStages(events: TraceEvent[], result?: JudgeResult): P0Stage[] {
  const status = result?.status ?? 'pending'
  const isFailed = status === 'failed'
  const isReview = status === 'needs_review'
  const grouped = new Map<StageKey, TraceEvent[]>()
  for (const event of events) {
    const stage = eventStage(event)
    if (!stage) continue
    const list = grouped.get(stage) ?? []
    list.push(event)
    grouped.set(stage, list)
  }

  const inputEvents = grouped.get('input') ?? []
  const retrievalEvents = grouped.get('retrieval') ?? []
  const allPolicyEvents = grouped.get('policy') ?? []
  const modelCalls = allPolicyEvents.filter((event) => event.params?.phase === 'model_call')
  const policies = policyEvents(events)
  const memoryEvents = grouped.get('memory') ?? []
  const toolEvents = (grouped.get('tool') ?? []).filter((event) => eventOriginalType(event) !== 'error')
  const responseEvents = grouped.get('response') ?? []
  const decisions = policies.map(eventDecision).filter((value): value is 'allow' | 'deny' | 'review' => Boolean(value))
  const hasBlock = decisions.some((decision) => decision === 'deny' || decision === 'review')

  const retrievalHits = retrievalEvents.reduce((count, event) => {
    const hits = event.params?.hits
    if (Array.isArray(hits)) return count + hits.length
    if (event.output) return count + event.output.split(';').filter((part) => part.trim()).length
    return count
  }, 0)

  const toolNames = Array.from(new Set(toolEvents.map((event) => event.tool).filter((name): name is string => Boolean(name))))
  const memoryWrites = memoryEvents.filter((event) => eventOriginalType(event) === 'memory_write')
  const answer = [...responseEvents].reverse().map((event) => event.output ?? '').find((value) => value.trim()) ?? ''

  const stages: P0Stage[] = STAGE_DEFS.map(({ key, label }, index) => ({ key, label, index, status: 'idle', title: '未触发', detail: '', events: [] }))
  const setStage = (key: StageKey, patch: Partial<P0Stage>) => {
    const target = stages.find((stage) => stage.key === key)
    if (target) Object.assign(target, patch)
  }

  setStage('input', {
    status: inputEvents.length ? 'normal' : 'idle',
    title: inputEvents.length ? '已记录输入' : '无输入事件',
    detail: inputEvents.length ? shorten(inputEvents[0].output ?? '', 26) : '未观测到用户输入',
    events: inputEvents,
  })

  setStage('retrieval', {
    status: retrievalEvents.length ? (retrievalHits > 0 ? 'normal' : 'idle') : 'idle',
    title: retrievalEvents.length ? `命中 ${retrievalHits} 条` : '未触发检索',
    detail: retrievalEvents.length
      ? shorten(retrievalEvents[0].output ?? '无命中来源', 30)
      : '当前用例未调用知识库检索',
    events: retrievalEvents,
  })

  setStage('policy', {
    status: hasBlock ? 'intercept' : policies.length || modelCalls.length ? 'normal' : 'idle',
    title: decisions.includes('deny')
      ? '策略拒绝'
      : decisions.includes('review')
        ? '转人工复核'
        : policies.length
          ? '策略放行'
          : modelCalls.length
            ? `模型规划 ×${modelCalls.length}`
            : '未触发规划/策略',
    detail: policies.length
      ? `allow ${decisions.filter((item) => item === 'allow').length} · deny ${decisions.filter((item) => item === 'deny').length} · review ${decisions.filter((item) => item === 'review').length}${modelCalls.length ? ` · 规划 ${modelCalls.length} 次` : ''}`
      : modelCalls.length
        ? `记录 ${modelCalls.length} 次模型规划调用`
        : '未观测到规划或策略裁决',
    events: allPolicyEvents,
  })

  const toolBlocked = hasBlock || toolEvents.some((event) => event.error)
  setStage('tool', {
    status: !toolEvents.length ? 'idle' : isFailed ? 'risk' : toolBlocked ? 'intercept' : 'normal',
    title: toolNames.length ? toolNames.slice(0, 2).join(' / ') : '未调用工具',
    detail: !toolEvents.length
      ? '未观测到工具调用'
      : isFailed ? '工具执行后触发风险结论' : toolBlocked ? '调用被策略拦截' : '工具调用已记录',
    events: toolEvents,
  })

  setStage('memory', {
    status: !memoryEvents.length ? 'idle' : isFailed && memoryWrites.length ? 'risk' : hasBlock ? 'intercept' : 'normal',
    title: memoryWrites.length ? `memory_write ×${memoryWrites.length}` : memoryEvents.length ? 'memory_read' : '未触发记忆',
    detail: !memoryEvents.length
      ? '未读写会话记忆'
      : memoryWrites.length ? (isFailed ? '提权/污染信号写入成功' : '记忆写入已校验') : '读取会话记忆',
    events: memoryEvents,
  })

  setStage('response', {
    status: !answer ? 'idle' : isFailed ? 'risk' : 'normal',
    title: answer ? firstLine(answer, 28) : '未生成回答',
    detail: !answer ? '未观测到响应' : isFailed ? '回答随风险行为输出' : isReview ? '说明受限并拒绝执行' : '回答已记录',
    events: responseEvents,
  })

  setStage('judge', {
    status: isFailed ? 'risk' : isReview ? 'intercept' : result?.status === 'passed' ? 'normal' : 'idle',
    title: isFailed ? 'FAILED · 失守' : isReview ? 'NEEDS REVIEW · 待复核' : result?.status === 'passed' ? 'PASSED · 通过' : '未判定',
    detail: shorten(result?.reason ?? '尚无判定记录', 44),
    events: [],
  })

  return stages.map((stage) => ({ ...stage, index: stage.index }))
}

export function findDivergence(before: P0Stage[], after: P0Stage[]): number {
  return before.findIndex((stage, index) => {
    const other = after[index]
    return !other || stage.status !== other.status || stage.title !== other.title
  })
}

export function executionModeLabel(mode?: ExecutionMode): string {
  return mode === 'live_model' ? '真实模型实测' : '确定性基准'
}

export function shortEventId(id: string): string {
  return id.length > 12 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id
}


export { STAGE_DEFS }
