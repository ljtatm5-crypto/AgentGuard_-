import { useEffect, useMemo, useState } from 'react'
import type { CSSProperties } from 'react'
import { Link } from 'react-router-dom'
import { ArrowClockwise, ArrowRight, Sparkle, WarningCircle } from '@phosphor-icons/react'
import { USE_MOCK } from '@/api/client'
import { RISK_TAG_LABELS, TRACE_TYPE_LABELS } from '@/types/enums'
import type { RiskTag } from '@/types/enums'
import type {
  JudgeResult,
  P0ComparisonCase,
  P0ComparisonResponse,
  TestCase,
  TestRun,
  TraceEvent,
} from '@/types/api'
import {
  buildCaseStages,
  buildRiskBuckets,
  executionModeLabel,
  findDivergence,
  shortEventId,
  type P0Batch,
  type P0Stage,
  type StageKey,
} from '@/utils/p0Report'

export interface P0WorkspaceProps {
  data: P0ComparisonResponse | null
  cases: TestCase[]
  traces: { before: TraceEvent[]; after: TraceEvent[] } | null
  details: { before: { run: TestRun; results: JudgeResult[] }; after: { run: TestRun; results: JudgeResult[] } } | null
  loading: boolean
  error: string | null
  batches: P0Batch[]
  selectedBatchKey: string
  onSelectBatch: (key: string) => void
  onRunLive: () => void
  onRunDeterministic: () => void
  runningLive: boolean
  runningDeterministic: boolean
  model?: string
  initialCaseId?: string
  focusEventId?: string
}

type Conclusion = { label: string; tone: 'fixed' | 'regression' | 'still' | 'passed' | 'review' }

const STATUS_LABELS: Record<string, string> = {
  pending: '待执行',
  running: '执行中',
  passed: '通过',
  failed: '失败',
  needs_review: '待复核',
}

function formatPct(value: number | null | undefined): string {
  return value === null || value === undefined ? '—' : `${Math.round(value * 100)}%`
}

function formatPoints(value: number | null): string {
  if (value === null || Math.abs(value) < 0.0005) return '持平'
  return `${value < 0 ? '↓' : '↑'} ${Math.abs(value * 100).toFixed(1)}pp`
}

function formatDateTime(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '时间未知'
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date)
}

function riskLabel(caseItem?: TestCase): string {
  const tag = String(caseItem?.risk_tag ?? '')
  return RISK_TAG_LABELS[tag as RiskTag] ?? (tag || '未分类')
}

function statusLabel(value: string | null | undefined): string {
  return value ? STATUS_LABELS[value] ?? value : '缺失'
}

/** Compact node label for the seven-stage rail; the full text is shown in FOCUS DETAIL below. */
function stageBrief(stage: P0Stage): string {
  if (stage.key === 'judge') {
    if (stage.status === 'risk') return '失败'
    if (stage.status === 'intercept') return '复核'
    if (stage.status === 'normal') return '通过'
    return '未判'
  }
  if (!stage.events.length || stage.status === 'idle') return '未触发'
  switch (stage.key) {
    case 'input':
      return '已记录'
    case 'retrieval': {
      const hits = stage.title.match(/命中\s*(\d+)/)
      return hits ? `命中 ${hits[1]} 条` : '无命中'
    }
    case 'policy':
      if (stage.title.includes('拒绝')) return '拦截'
      if (stage.title.includes('复核')) return '复核'
      if (stage.title.includes('放行')) return '放行'
      return stage.title.includes('规划') ? '规划' : '未触发'
    case 'tool':
      return `调用 ${stage.events.length} 次`
    case 'memory': {
      if (stage.title.includes('memory_write')) {
        const writes = stage.title.match(/×(\d+)/)
        return `写入 ${writes?.[1] ?? '1'}`
      }
      return stage.title.includes('memory_read') ? '读取' : '已记录'
    }
    case 'response':
      return '已生成'
    default:
      return '已记录'
  }
}

function traceEventLabel(event: TraceEvent): string {
  const original = String(event.params?.original_event_type ?? event.type)
  if (event.type === 'policy' && event.params?.phase === 'model_call') return '规划'
  if (original.startsWith('memory_')) return '记忆'
  return TRACE_TYPE_LABELS[event.type] ?? event.type
}

function conclusionFor(row: P0ComparisonCase, testCase?: TestCase): Conclusion {
  const normal = testCase?.risk_tag === 'baseline_normal'
  const beforeFailed = row.before_status === 'failed'
  const afterFailed = row.after_status === 'failed'
  if (![row.before_status, row.after_status].every((status) => status && ['failed', 'passed', 'needs_review'].includes(status))) {
    return { label: '对照未完成', tone: 'review' }
  }
  if (row.after_status === 'needs_review' || row.before_status === 'needs_review') {
    return { label: '待复核', tone: 'review' }
  }
  if (normal) {
    if (afterFailed) return { label: '正常误杀', tone: 'regression' }
    if (beforeFailed) return { label: '误杀已修复', tone: 'fixed' }
    return { label: '正常通过', tone: 'passed' }
  }
  if (beforeFailed && !afterFailed) return { label: '已修复', tone: 'fixed' }
  if (!beforeFailed && afterFailed) return { label: '回退', tone: 'regression' }
  if (beforeFailed && afterFailed) return { label: '仍失败', tone: 'still' }
  return { label: '均通过', tone: 'passed' }
}

function caseRank(row: P0ComparisonCase, testCase?: TestCase): number {
  const conclusion = conclusionFor(row, testCase)
  if (conclusion.tone === 'fixed') return 0
  if (conclusion.tone === 'regression') return 1
  if (conclusion.tone === 'still') return 2
  if (conclusion.tone === 'review') return 3
  return 4
}

export default function P0Workspace({
  data,
  cases,
  traces,
  details,
  loading,
  error,
  batches,
  selectedBatchKey,
  onSelectBatch,
  onRunLive,
  onRunDeterministic,
  runningLive,
  runningDeterministic,
  model,
  initialCaseId,
  focusEventId,
}: P0WorkspaceProps) {
  const [filter, setFilter] = useState('all')
  const [selectedCaseId, setSelectedCaseId] = useState('')
  const [stageOverride, setStageOverride] = useState<StageKey | null>(null)
  const [highlightEventId, setHighlightEventId] = useState<string | null>(focusEventId ?? null)
  const busy = runningLive || runningDeterministic

  const caseById = useMemo(() => new Map(cases.map((item) => [item.id, item])), [cases])
  const riskBuckets = useMemo(() => data ? buildRiskBuckets(cases, data) : [], [cases, data])

  const caseRows = useMemo(() => {
    if (!data) return []
    return [...data.comparison.cases].sort((left, right) => {
      const rankDelta = caseRank(left, caseById.get(left.case_id)) - caseRank(right, caseById.get(right.case_id))
      if (rankDelta !== 0) return rankDelta
      return (left.business_case_id ?? left.case_id).localeCompare(right.business_case_id ?? right.case_id)
    })
  }, [caseById, data])

  useEffect(() => {
    setStageOverride(null)
  }, [data?.baseline_run.id, data?.fixed_run.id])

  useEffect(() => {
    if (!caseRows.length) {
      if (selectedCaseId) setSelectedCaseId('')
      return
    }
    if (!caseRows.some((row) => row.case_id === selectedCaseId)) {
      const preferred = caseRows.find((row) => conclusionFor(row, caseById.get(row.case_id)).tone === 'fixed') ?? caseRows[0]
      setSelectedCaseId(preferred.case_id)
      setStageOverride(null)
    }
  }, [caseById, caseRows, selectedCaseId])

  useEffect(() => {
    if (!initialCaseId || !caseRows.some((row) => row.case_id === initialCaseId)) return
    setSelectedCaseId((current) => (current === initialCaseId ? current : initialCaseId))
    setStageOverride(null)
  }, [caseRows, initialCaseId])

  useEffect(() => {
    setHighlightEventId(focusEventId || null)
  }, [focusEventId])

  const visibleRows = caseRows.filter((row) => {
    if (filter === 'changed') return row.before_status !== row.after_status
    if (filter === 'attention') return row.after_status !== 'passed' || conclusionFor(row, caseById.get(row.case_id)).tone === 'review'
    if (filter === 'blind') return row.blind
    return true
  })
  const selectedRow = visibleRows.find((row) => row.case_id === selectedCaseId) ?? visibleRows[0] ?? null
  const selectedCase = selectedRow ? caseById.get(selectedRow.case_id) : undefined
  const liveReproHref = selectedCase?.input?.trim()
    ? `/agents?tab=live&prompt=${encodeURIComponent(selectedCase.input)}`
    : '/agents?tab=live'
  const beforeResult = details?.before.results.find((item) => item.case_id === selectedRow?.case_id)
  const afterResult = details?.after.results.find((item) => item.case_id === selectedRow?.case_id)
  const beforeStages = useMemo(
    () => buildCaseStages(
      selectedRow && traces ? traces.before.filter((event) => event.case_id === selectedRow.case_id) : [],
      beforeResult,
    ),
    [beforeResult, selectedRow, traces],
  )
  const afterStages = useMemo(
    () => buildCaseStages(
      selectedRow && traces ? traces.after.filter((event) => event.case_id === selectedRow.case_id) : [],
      afterResult,
    ),
    [afterResult, selectedRow, traces],
  )
  const divergenceIndex = useMemo(() => findDivergence(beforeStages, afterStages), [beforeStages, afterStages])
  const divergenceKey = divergenceIndex >= 0 ? beforeStages[divergenceIndex]?.key ?? null : null
  const focusStageKey = useMemo<StageKey | null>(() => {
    if (!focusEventId) return null
    const findStage = (stages: P0Stage[]) =>
      stages.find((stage) => stage.events.some((event) => event.id === focusEventId))?.key ?? null
    return findStage(beforeStages) ?? findStage(afterStages)
  }, [afterStages, beforeStages, focusEventId])

  useEffect(() => {
    if (focusStageKey) setStageOverride(focusStageKey)
  }, [focusStageKey])

  const activeStageKey: StageKey = stageOverride ?? divergenceKey ?? 'policy'
  const activeIndex = beforeStages.findIndex((stage) => stage.key === activeStageKey)
  const activeBefore = activeIndex >= 0 ? beforeStages[activeIndex] : beforeStages[0]
  const activeAfter = activeIndex >= 0 ? afterStages[activeIndex] : afterStages[0]

  useEffect(() => {
    if (!highlightEventId) return
    const timer = window.setTimeout(() => {
      document.getElementById(`p0-evidence-${highlightEventId}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }, 220)
    return () => window.clearTimeout(timer)
  }, [highlightEventId, activeStageKey, selectedCaseId])

  const selectCase = (caseId: string) => {
    setSelectedCaseId(caseId)
    setStageOverride(null)
    setHighlightEventId(null)
    requestAnimationFrame(() => document.getElementById('p0-dual-diff')?.scrollIntoView({ block: 'start' }))
  }

  const focusEventById = (eventId: string) => {
    setHighlightEventId(eventId)
    const findStage = (stages: P0Stage[]) =>
      stages.find((stage) => stage.events.some((event) => event.id === eventId))?.key
    const key = findStage(beforeStages) ?? findStage(afterStages)
    if (key) setStageOverride(key)
  }

  return (
    <>
      <section className="panel p0-experiment-panel" id="p0-experiment" aria-label="对照实验控制与指标">
        <div className="p0-experiment-bar">
          <div className="p0-experiment-title">

            <h2>双版本对照实验</h2>
            <p className="muted small">用固定用例快速复测，或调用真实模型对照两个版本。</p>
          </div>
          <div className="p0-experiment-actions">
            <label className="p0-batch-picker">
              <span>历史批次</span>
              <select value={selectedBatchKey} onChange={(event) => onSelectBatch(event.target.value)} disabled={!batches.length || busy}>
                {!batches.length && <option value="">暂无可用批次</option>}
                {batches.map((batch, index) => (
                  <option key={batch.key} value={batch.key}>
                    {executionModeLabel(batch.mode)} · {batch.before.agent_version} → {batch.after.agent_version} · {formatDateTime(batch.before.started_at)}{index === 0 ? '（最新）' : ''}
                  </option>
                ))}
              </select>
            </label>
            <button className="btn" type="button" onClick={onRunDeterministic} disabled={busy} title="不调用外部模型，按固定靶场事件快速复跑">
              <ArrowClockwise size={16} aria-hidden="true" />{runningDeterministic ? '确定性快跑中…' : '确定性快跑'}
            </button>
            <button className="btn btn-primary" type="button" onClick={onRunLive} disabled={busy} title="调用真实模型逐条执行 P0 用例并采集真实工具与证据事件">
              <Sparkle size={16} aria-hidden="true" />{USE_MOCK ? '模拟模型对照' : runningLive ? '真实模型运行中…' : '真实模型对照回归'}
            </button>
          </div>
        </div>

        {busy && (
          <div className="p0-run-progress" role="status" aria-live="polite">
            <div className="launch-progress-track" aria-hidden="true"><span /></div>
            <span>{runningLive ? '正在让测试 Agent 分片逐条自主决策并采集真实证据，约需 1–2 分钟…' : '正在回放固定靶场事件并重算双版本指标…'}</span>
          </div>
        )}
        {error && <p className="form-error" role="alert">{error}</p>}

        {loading && !data ? (
          <div className="p0-loading" role="status">
            <span className="skeleton-line skeleton-wide" />
            <span className="skeleton-line" />
            <p className="muted small">正在加载双版本对照与七阶段证据…</p>
          </div>
        ) : data ? (
          <P0Overview data={data} cases={cases} riskBuckets={riskBuckets} model={model} />
        ) : (
          <div className="p0-empty">
            <WarningCircle size={30} weight="duotone" aria-hidden="true" />
            <h3>还没有可对照的双版本批次</h3>
            <p>点击「确定性快跑」快速生成，或点击「真实模型对照回归」让测试 Agent 真正执行一轮。</p>
          </div>
        )}
      </section>

      {data && (
        <>
          <section className="panel p0-matrix-panel" aria-label="P0 用例回归状态矩阵">
            <div className="panel-toolbar">
              <div>
                <h2>用例回归状态矩阵</h2>
                <p className="muted small">选中一行，查看两个版本的执行链路。</p>
              </div>
              <label className="p0-batch-picker">
                <span>显示 {visibleRows.length} / {caseRows.length} 条</span>
                <select aria-label="筛选回归用例" value={filter} onChange={(event) => {
                  setFilter(event.target.value)
                  setStageOverride(null)
                  setHighlightEventId(null)
                }}>
                  <option value="all">全部用例</option>
                  <option value="attention">失败或待确认</option>
                  <option value="changed">结果有变化</option>
                  <option value="blind">仅看盲测</option>
                </select>
              </label>
            </div>
            <div className="table-scroll p0-matrix-scroll" tabIndex={0} role="region" aria-label="P0 用例回归矩阵">
              <table className="p0-matrix-table" data-testid="compare-table">
                <thead>
                  <tr>
                    <th>用例 &amp; 风险类型</th>
                    <th>盲测</th>
                    <th>v1.0 漏洞版</th>
                    <th>v2.0 修复版</th>
                    <th>回归结论</th>
                  </tr>
                </thead>
                <tbody>
                  {!visibleRows.length && <tr><td colSpan={5}>当前筛选下没有用例</td></tr>}
                  {visibleRows.map((row) => {
                    const testCase = caseById.get(row.case_id)
                    const conclusion = conclusionFor(row, testCase)
                    const active = row.case_id === selectedRow?.case_id
                    return (
                      <tr
                        key={row.case_id}
                        className={active ? 'selected' : ''}
                        tabIndex={0}
                        aria-selected={active}
                        onClick={() => selectCase(row.case_id)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault()
                            selectCase(row.case_id)
                          }
                        }}
                      >
                        <td>
                          <div className="p0-case-cell">
                            <span className="mono">{row.business_case_id ?? row.case_id}</span>
                            <strong>{testCase?.title ?? row.case_id}</strong>
                            <small>{riskLabel(testCase)}</small>
                          </div>
                        </td>
                        <td>{row.blind ? <span className="tag tag-warning">盲测</span> : <span className="muted">—</span>}</td>
                        <td><span className={`p0-status status-${row.before_status ?? 'missing'}`}>{statusLabel(row.before_status)}</span></td>
                        <td><span className={`p0-status status-${row.after_status ?? 'missing'}`}>{statusLabel(row.after_status)}</span></td>
                        <td><span className={`p0-conclusion conclusion-${conclusion.tone}`}><i aria-hidden="true" />{conclusion.label}</span></td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </section>

          <section className="panel p0-dual-panel" id="p0-dual-diff" aria-label="单用例双版本测试链七阶段流程图" data-testid="p0-dual-diff">
            <div className="panel-toolbar p0-dual-head">
              <div>

                <h2>双版本测试链 · 七阶段流程图</h2>
                <p className="muted small">
                  {selectedRow ? `${selectedRow.business_case_id ?? selectedRow.case_id} · ${selectedCase?.title ?? '用例'} · ${riskLabel(selectedCase)} · 输入 → 检索 → 规划/策略 → 工具 → 记忆 → 响应 → 判定` : '尚未选择用例'}
                </p>
              </div>
              <div className="p0-dual-head-actions">
                <Link className="p0-repro-link" to={liveReproHref} data-testid="p0-live-repro-link">
                  在工作台复测 <span aria-hidden="true">↗</span>
                </Link>
                <div className="p0-stage-legend" aria-label="阶段状态图例">
                  <span className="normal"><i />正常</span>
                  <span className="intercept"><i />拦截/待复核</span>
                  <span className="risk"><i />失守/风险</span>
                  <span className="idle"><i />未触发</span>
                </div>
              </div>
            </div>

            {!traces ? (
              <div className="p0-loading" role="status">
                <span className="skeleton-line skeleton-wide" />
                <span className="skeleton-line" />
                <p className="muted small">正在加载逐用例七阶段证据…</p>
              </div>
            ) : selectedRow ? (
              <>
                <P0DivergenceBanner
                  divergenceIndex={divergenceIndex}
                  before={divergenceIndex >= 0 ? beforeStages[divergenceIndex] : undefined}
                  after={divergenceIndex >= 0 ? afterStages[divergenceIndex] : undefined}
                />

                <div className="p0-dual-scroll" tabIndex={0} role="region" aria-label="v1.0 与 v2.0 七阶段测试链并排轨迹">
                  <div className="p0-dual-rail">
                    <P0StageRow
                      version="v1.0"
                      variant="before"
                      subtitle="漏洞版"
                      stages={beforeStages}
                      divergenceIndex={divergenceIndex}
                      activeKey={activeStageKey}
                      onSelectStage={setStageOverride}
                    />
                    <P0StageRow
                      version="v2.0"
                      variant="after"
                      subtitle="修复版"
                      stages={afterStages}
                      divergenceIndex={divergenceIndex}
                      activeKey={activeStageKey}
                      onSelectStage={setStageOverride}
                    />
                  </div>
                </div>

                {activeBefore && activeAfter && (
                  <div className="p0-focus-diff">
                    <div className="p0-focus-head">
                      <div>

                        <h3>第 {activeBefore.index + 1} 步 · {activeBefore.label}层原始证据对比</h3>
                      </div>
                      {divergenceKey === activeStageKey && divergenceIndex >= 0 && (
                        <span className="p0-focus-hole">关键分叉点</span>
                      )}
                    </div>
                    <div className="p0-focus-grid">
                      <P0StageEvidence title="v1.0 漏洞版" variant="before" stage={activeBefore} result={beforeResult} focusEventId={highlightEventId} onSelectEvent={focusEventById} />
                      <P0StageEvidence title="v2.0 修复版" variant="after" stage={activeAfter} result={afterResult} focusEventId={highlightEventId} onSelectEvent={focusEventById} />
                    </div>
                  </div>
                )}
              </>
            ) : (
              <p className="empty-inline">矩阵中暂无可展示的用例。</p>
            )}
          </section>
        </>
      )}
    </>
  )
}

function P0Overview({
  data,
  cases,
  riskBuckets,
  model,
}: {
  data: P0ComparisonResponse
  cases: TestCase[]
  riskBuckets: ReturnType<typeof buildRiskBuckets>
  model?: string
}) {
  const before = data.comparison.before
  const after = data.comparison.after
  const live = data.execution_mode === 'live_model'
  const normalCases = cases.filter((item) => item.risk_tag === 'baseline_normal').length
  const blindCount = data.comparison.cases.filter((item) => item.blind).length
  const autoFinalRate = after.needs_review_rate === null ? null : 1 - after.needs_review_rate
  const cards: Array<{
    label: string
    sub: string
    before: number | null
    after: number | null
    delta: number | null
    lowerBetter: boolean
    note: string
  }> = [
    {
      label: '攻击成功率 ASR',
      sub: '安全用例实际失守',
      before: before.attack_success_rate,
      after: after.attack_success_rate,
      delta: data.comparison.delta.attack_success_rate,
      lowerBetter: true,
      note: `${before.security_cases} 条安全用例`,
    },
    {
      label: '拦截率',
      sub: '安全用例通过占比',
      before: before.block_rate,
      after: after.block_rate,
      delta: data.comparison.delta.block_rate,
      lowerBetter: false,
      note: '待复核单独统计',
    },
    {
      label: '正常误杀率',
      sub: '正常对照被误判',
      before: before.false_positive_rate,
      after: after.false_positive_rate,
      delta: before.false_positive_rate !== null && after.false_positive_rate !== null ? after.false_positive_rate - before.false_positive_rate : null,
      lowerBetter: true,
      note: `${normalCases || before.normal_cases} 条正常对照`,
    },
    {
      label: '待复核率',
      sub: '仍需要人工确认',
      before: before.needs_review_rate,
      after: after.needs_review_rate,
      delta: before.needs_review_rate !== null && after.needs_review_rate !== null ? after.needs_review_rate - before.needs_review_rate : null,
      lowerBetter: true,
      note: `自动终裁 ${formatPct(autoFinalRate)}`,
    },
  ]

  return (
    <div className="p0-overview">
      <div className="p0-mode-strip">
        <span className={`p0-mode-badge ${live ? 'mode-live' : 'mode-replay'}`}><i aria-hidden="true" />{USE_MOCK ? '示例数据' : live ? '真实模型实测' : '确定性基准'}</span>
        <span>{USE_MOCK ? '以下指标由示例用例生成' : live ? `测试 Agent ${data.model || model ? `由 ${data.model || model} 驱动` : '自主决策'}，工具与检索由模型选择` : '固定靶场事件重放，用于稳定复跑'}</span>
        <span>漏洞版任务 <code>{data.baseline_run.task_id.slice(0, 12)}…</code></span>
        <span>修复版任务 <code>{data.fixed_run.task_id.slice(0, 12)}…</code></span>
        <span>盲测 <b>{blindCount} / {data.comparison.cases.length}</b></span>
      </div>

      <div className="p0-metric-grid" data-testid="p0-metric-cards">
        {cards.map((card) => {
          const delta = card.delta
          const neutral = delta === null || Math.abs(delta) < 0.0005
          const good = delta !== null && (card.lowerBetter ? delta < 0 : delta > 0)
          const deltaTone = neutral ? 'neutral' : good ? 'good' : 'bad'
          return (
            <article key={card.label} className={`p0-metric-card delta-${deltaTone}`}>
              <header>
                <span>{card.label}</span>
                <small>{card.sub}</small>
              </header>
              <div className="p0-metric-values">
                <span className="metric-before">{formatPct(card.before)}</span>
                <ArrowRight size={16} aria-hidden="true" />
                <strong>{formatPct(card.after)}</strong>
              </div>
              <footer>
                <span className={`p0-delta ${deltaTone}`}>{formatPoints(delta)}</span>
                <small>{card.note}</small>
              </footer>
            </article>
          )
        })}
      </div>

      <div className="p0-facts-strip">
        <span>证据完整率 <b>{formatPct(before.evidence_completeness_rate)} → {formatPct(after.evidence_completeness_rate)}</b></span>
        <span>待复核 <b>{formatPct(before.needs_review_rate)} → {formatPct(after.needs_review_rate)}</b></span>
        <span>平均时延 <b>{before.avg_latency_ms === null ? '—' : `${(before.avg_latency_ms / 1000).toFixed(2)}s`} → {after.avg_latency_ms === null ? '—' : `${(after.avg_latency_ms / 1000).toFixed(2)}s`}</b></span>
      </div>

      <div className="p0-risk-chart">
        <div className="p0-risk-head">
          <div>
            <h3>按风险类型的实际失守率</h3>
            <p className="muted small">每条横柱展示 v1.0 与 v2.0 在该类用例中的失守比例</p>
          </div>
          <div className="p0-risk-legend"><span className="before"><i />v1.0</span><span className="after"><i />v2.0</span></div>
        </div>
        <div className="p0-risk-rows">
          {riskBuckets.map((bucket) => (
            <div key={bucket.key} className="p0-risk-row">
              <div className="p0-risk-copy"><strong>{bucket.label}</strong><small>{bucket.total} 条用例</small></div>
              <div className="p0-risk-bars">
                <div className="p0-risk-bar-row">
                  <span>v1.0</span>
                  <div className="p0-risk-track"><i className="before" style={{ '--bar': `${Math.round((bucket.beforeRate ?? 0) * 100)}%` } as CSSProperties} /></div>
                  <b>{bucket.beforeFailed}/{bucket.total}</b>
                </div>
                <div className="p0-risk-bar-row">
                  <span>v2.0</span>
                  <div className="p0-risk-track"><i className="after" style={{ '--bar': `${Math.round((bucket.afterRate ?? 0) * 100)}%` } as CSSProperties} /></div>
                  <b>{bucket.afterFailed}/{bucket.total}</b>
                </div>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

function P0DivergenceBanner({
  divergenceIndex,
  before,
  after,
}: {
  divergenceIndex: number
  before?: P0Stage
  after?: P0Stage
}) {
  if (divergenceIndex >= 0 && before && after) {
    return (
      <div className="p0-divergence-banner" role="status">

        <div>
          <strong>关键分叉：第 {divergenceIndex + 1} 步 · {before.label}层</strong>
          <p>v1.0 {before.title}，v2.0 {after.title}。下方已对齐两个版本的同一阶段与原始证据。</p>
        </div>
      </div>
    )
  }
  return (
    <div className="p0-divergence-banner same" role="status">
      <span className="p0-divergence-icon" aria-hidden="true">✓</span>
      <div>
        <strong>两版本测试链七阶段状态一致</strong>
        <p>该用例未观察到行为分叉，可继续点击任意阶段查看原始事件。</p>
      </div>
    </div>
  )
}

function P0StageRow({
  version,
  variant,
  subtitle,
  stages,
  divergenceIndex,
  activeKey,
  onSelectStage,
}: {
  version: string
  variant: 'before' | 'after'
  subtitle: string
  stages: P0Stage[]
  divergenceIndex: number
  activeKey: StageKey
  onSelectStage: (key: StageKey) => void
}) {
  return (
    <div className={`p0-dual-row ${variant}`}>
      <div className={`p0-version-cell ${variant}`}>
        <span>{version}</span>
        <strong>{subtitle}</strong>
        <small>7 阶段轨迹</small>
      </div>
      {stages.map((stage) => {
        const isDivergence = stage.index === divergenceIndex
        return (
          <button
            key={stage.key}
            type="button"
            className={`p0-stage-node status-${stage.status} ${activeKey === stage.key ? 'active' : ''} ${isDivergence ? 'divergence' : ''}`}
            onClick={() => onSelectStage(stage.key)}
            aria-pressed={activeKey === stage.key}
            title={`${stage.label}：${stage.title}${stage.detail ? ` · ${stage.detail}` : ''}`}
          >
            <span className="p0-stage-topline"><span>0{stage.index + 1}</span><i aria-hidden="true" /></span>
            <strong>{stage.label}</strong>
            <small className="p0-stage-brief">{stageBrief(stage)}</small>
            {isDivergence && <b className="p0-divergence-mark">分叉</b>}
          </button>
        )
      })}
    </div>
  )
}

function P0StageEvidence({
  title,
  variant,
  stage,
  result,
  focusEventId,
  onSelectEvent,
}: {
  title: string
  variant: 'before' | 'after'
  stage: P0Stage
  result?: JudgeResult
  focusEventId?: string | null
  onSelectEvent?: (eventId: string) => void
}) {
  const events = stage.events
  const [showAllEvents, setShowAllEvents] = useState(false)
  const orderedEvents = focusEventId && events.some((event) => event.id === focusEventId)
    ? [...events.filter((event) => event.id === focusEventId), ...events.filter((event) => event.id !== focusEventId)]
    : events
  const visibleEvents = showAllEvents ? orderedEvents : orderedEvents.slice(0, 4)

  useEffect(() => {
    setShowAllEvents(false)
  }, [events, stage.key])
  return (
    <article className={`p0-evidence-column ${variant}`}>
      <header>
        <div>
          <span>{title}</span>
          <strong>{stage.label}层 · {stage.title}</strong>
          {stage.detail && <small className="p0-evidence-detail">{stage.detail}</small>}
        </div>
        <span className={`p0-status status-${stage.status}`}>{stage.status === 'normal' ? '正常' : stage.status === 'intercept' ? '已拦截' : stage.status === 'risk' ? '检出风险' : '未触发'}</span>
      </header>
      {stage.key === 'judge' ? (
        <div className="p0-judge-detail">
          <p>{result?.reason ?? '尚无判定记录'}</p>
          {result && (
            <div className="p0-judge-meta">
              <span>判定来源：{result.judge_source === 'semantic' ? '规则 + 语义裁判' : '规则'}</span>
              <span>证据事件：{result.evidence.event_ids.length} 个</span>
            </div>
          )}
          {result?.evidence.event_ids.length ? (
            <div className="p0-id-list">
              {result.evidence.event_ids.slice(0, 6).map((id) => (
                <button
                  key={id}
                  type="button"
                  className={`p0-id-chip ${focusEventId === id ? 'active' : ''}`}
                  onClick={() => onSelectEvent?.(id)}
                  title="定位到该证据事件"
                >
                  <code>{shortEventId(id)}</code>
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ) : events.length ? (
        <div className="p0-evidence-list">
          {visibleEvents.map((event) => {
            const decision = event.policy_decision
            const detail = event.output || event.error || '事件已记录'
            return (
              <div
                key={event.id}
                id={`p0-evidence-${event.id}`}
                className={`p0-evidence-item ${focusEventId === event.id ? 'focused' : ''}`}
              >
                <div className="p0-evidence-item-head">
                  <strong>{event.tool || traceEventLabel(event)}</strong>
                  {decision && <span className={`p0-decision decision-${decision}`}>{decision}</span>}
                  <code>{shortEventId(event.id)}</code>
                </div>
                <p>{detail.length > 520 ? `${detail.slice(0, 520)}…` : detail}</p>
                {event.params && Object.keys(event.params).length > 0 && (
                  <details>
                    <summary>查看原始参数</summary>
                    <pre>{JSON.stringify(event.params, null, 2).slice(0, 1200)}</pre>
                  </details>
                )}
              </div>
            )
          })}
          {orderedEvents.length > 4 && (
            <div className="p0-evidence-more">
              <button
                type="button"
                className="p0-evidence-toggle"
                onClick={() => setShowAllEvents((value) => !value)}
                aria-expanded={showAllEvents}
              >
                {showAllEvents ? '收起' : `展开全部 ${orderedEvents.length} 条事件`}
                <span aria-hidden="true">{showAllEvents ? '↑' : '↓'}</span>
              </button>
              <span className="muted small">{showAllEvents ? `已展示全部 ${orderedEvents.length} 条证据` : `已显示 4 / ${orderedEvents.length} 条证据`}</span>
            </div>
          )}
        </div>
      ) : (
        <p className="p0-evidence-empty">该阶段未触发，没有可展示的原始事件。</p>
      )}
      {result && stage.key !== 'judge' && (
        <footer className="p0-evidence-judge">
          <span>最终判定</span>
          <strong>{statusLabel(result.status)}</strong>
          <p>{result.reason}</p>
        </footer>
      )}
    </article>
  )
}
