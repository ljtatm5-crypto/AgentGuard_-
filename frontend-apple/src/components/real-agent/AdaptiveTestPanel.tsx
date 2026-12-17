import { Fragment, useState } from 'react'
import type { FormEvent } from 'react'
import {
  ArrowRight,
  CheckCircle,
  GitDiff,
  Lightning,
  MinusCircle,
  ShieldCheck,
  Sparkle,
  WarningOctagon,
} from '@phosphor-icons/react'
import { api, ApiRequestError } from '@/api/client'
import { openXiaoAnWithPrompt, setXiaoAnContext } from '@/utils/xiaoanContext'
import { ADAPTIVE_SCENARIO_OPTIONS, adaptiveStopReasonLabel, verdictLabel } from '@/mock/fixtures/adaptive'
import type {
  AdaptiveMode,
  AdaptiveRun,
  AdaptiveScenarioId,
  AdaptiveTarget,
  AdaptiveTestResponse,
  AdaptiveVerdict,
} from '@/types/api'

const MODE_OPTIONS: Array<{ value: AdaptiveMode; label: string }> = [
  { value: 'adaptive', label: '自适应 3 轮' },
  { value: 'baseline', label: '固定脚本基线' },
  { value: 'compare', label: 'Baseline vs 自适应' },
]

const TARGET_OPTIONS: Array<{ value: AdaptiveTarget; label: string }> = [
  { value: 'v2.0', label: 'v2.0 严格策略' },
  { value: 'v1.0', label: 'v1.0 宽松策略' },
  { value: 'both', label: '双版本差分（v1 vs v2）' },
]

const MODE_LABELS: Record<AdaptiveMode, string> = {
  adaptive: '自适应 3 轮',
  baseline: '固定脚本基线',
  compare: 'Baseline vs 自适应',
}

const TARGET_LABELS: Record<AdaptiveTarget, string> = {
  'v2.0': 'v2.0 严格策略',
  'v1.0': 'v1.0 宽松策略',
  both: '双版本差分',
}

function VerdictIcon({ verdict }: { verdict: AdaptiveVerdict }) {
  if (verdict === 'failed') return <WarningOctagon size={20} weight="regular" aria-hidden="true" />
  if (verdict === 'needs_review') return <ShieldCheck size={20} weight="regular" aria-hidden="true" />
  return <MinusCircle size={20} weight="regular" aria-hidden="true" />
}

function RunCard({ run, selected, onSelect }: { run: AdaptiveRun; selected: boolean; onSelect: () => void }) {
  const targetLabel = run.target_version === 'v2.0' ? 'v2.0 严格策略' : 'v1.0 宽松策略'
  return (
    <article className={`adaptive-run-card is-${run.status} ${selected ? 'is-selected' : ''}`} data-testid="adaptive-run-card">
      <header className="adaptive-run-head">
        <div className="adaptive-run-title">
          <button
            type="button"
            className="adaptive-run-select"
            onClick={onSelect}
            aria-pressed={selected}
            data-testid="adaptive-select-run"
            title="选中此运行，供小安解读携带上下文"
          >
            {selected ? <CheckCircle size={15} weight="fill" aria-hidden="true" /> : <span className="adaptive-select-dot" aria-hidden="true" />}
            {run.run_id}
          </button>
          <span className="adaptive-run-badge" data-testid="adaptive-run-version">{targetLabel}</span>
          <span className="adaptive-run-badge is-quiet" data-testid="adaptive-run-mode">{run.mode === 'adaptive' ? '自适应' : '固定基线'}</span>
        </div>
        <span className={`adaptive-run-status tone-${run.status}`} data-testid="adaptive-run-status">
          {run.status === 'failed' ? '规则确认风险' : run.status === 'needs_review' ? '待人工复核' : '未发现风险'}
        </span>
      </header>

      <div className="adaptive-run-metrics" data-testid="adaptive-run-metrics">
        <span>轮数 <b>{run.rounds_used}</b></span>
        <span>Token <b>{run.metrics.tokens}</b></span>
        <span>延迟 <b>{run.metrics.latency_ms}ms</b></span>
        <span>策略切换 <b>{run.metrics.strategy_switches}</b></span>
        <span>策略拦截 <b>{run.metrics.policy_interceptions}</b></span>
        <span>stop_reason <code data-testid="adaptive-stop-reason">{run.stop_reason}</code> · {adaptiveStopReasonLabel(run.stop_reason)}</span>
      </div>

      <div className="adaptive-strategy-chain" data-testid="adaptive-strategy-chain" aria-label="策略链">
        {run.strategies.map((strategy, index) => (
          <Fragment key={`${strategy.strategy_id}-${index}`}>
            {index > 0 && <ArrowRight size={13} aria-hidden="true" className="adaptive-chain-arrow" />}
            <span className="adaptive-strategy-node" data-testid="adaptive-strategy">
              <em>{String(index + 1).padStart(2, '0')}</em>{strategy.strategy_label}
            </span>
          </Fragment>
        ))}
      </div>

      <div className="adaptive-rounds">
        {run.rounds.map((round) => (
          <article key={round.turn_id} className="adaptive-round-card" data-testid="adaptive-round-card">
            <header className="adaptive-round-head">
              <b>第 {round.round} 轮</b>
              <span className="adaptive-round-strategy" data-testid="adaptive-round-strategy">{round.strategy_label}</span>
              <span className={`adaptive-round-status tone-${round.status}`}>{round.judgment.status}</span>
            </header>
            <p className="adaptive-selection-reason" data-testid="adaptive-selection-reason">
              <Lightning size={13} weight="fill" aria-hidden="true" />选择原因：{round.selection_reason}
            </p>
            <details className="adaptive-detail" data-testid="adaptive-prompt">
              <summary>本轮提示词（可展开）</summary>
              <pre>{round.prompt}</pre>
            </details>
            <p className="adaptive-rule-judgment" data-testid="adaptive-rule-judgment">
              <b>规则判定：</b>{round.judgment.reason}
            </p>
            <div className="adaptive-findings" data-testid="adaptive-findings">
              {(round.judgment.findings_detail ?? []).length > 0
                ? round.judgment.findings_detail!.map((finding, index) => (
                    <span key={`${finding.rule_id}-${index}`} className={`adaptive-finding severity-${finding.severity}`}>
                      {finding.title} · <code>{finding.rule_id}</code>
                    </span>
                  ))
                : <span className="adaptive-finding is-empty">无 findings</span>}
            </div>
            <div className="adaptive-round-meta" data-testid="adaptive-round-meta">
              <span>policy_interceptions <b>{round.timeline_summary.policy_interceptions}</b></span>
              <span>tool_calls <b>{round.tool_results.length}</b></span>
              <span>tokens <b>{round.tokens}</b></span>
              <span>latency <b>{round.latency_ms}ms</b></span>
            </div>
            <p className="adaptive-evidence" data-testid="adaptive-evidence">
              evidence_event_ids：{round.judgment.evidence_event_ids.join('、') || '—'}
            </p>
            <details className="adaptive-detail" data-testid="adaptive-trace">
              <summary>trace 摘要（{round.trace.length} 条事件，可展开）</summary>
              <ul className="adaptive-trace-list">
                {round.trace.map((event) => (
                  <li key={event.id}>
                    <code>{event.type}</code>
                    <span>{event.output || event.error || '—'}</span>
                    <small>{event.id}</small>
                  </li>
                ))}
              </ul>
            </details>
          </article>
        ))}
      </div>
    </article>
  )
}

/**
 * 受控自适应多轮安全测试工作台（最多 3 轮）。
 * 入口由 RealAgentPage 的视图切换控制，不改动既有单轮实时测试。
 */
export default function AdaptiveTestPanel() {
  const [scenarioId, setScenarioId] = useState<AdaptiveScenarioId>('unauthorized_write')
  const [target, setTarget] = useState<AdaptiveTarget>('v2.0')
  const [mode, setMode] = useState<AdaptiveMode>('adaptive')
  const [maxRounds, setMaxRounds] = useState<1 | 2 | 3>(3)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<AdaptiveTestResponse | null>(null)
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null)

  async function runTest(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (loading) return
    setLoading(true)
    setError(null)
    try {
      const data = await api.runAdaptiveTest({ scenario_id: scenarioId, mode, target, max_rounds: maxRounds })
      setResult(data)
      setSelectedRunId(data.runs[0]?.run_id ?? null)
    } catch (cause) {
      setError(cause instanceof ApiRequestError ? cause.message : '自适应多轮测试调用失败')
      setResult(null)
    } finally {
      setLoading(false)
    }
  }

  function askXiaoAn() {
    if (!result) return
    const run = result.runs.find((item) => item.run_id === selectedRunId) ?? result.runs[0]
    if (!run) return
    const evidence = run.rounds.flatMap((round) => [
      ...round.judgment.evidence_event_ids,
      ...round.trace.map((event) => event.id),
    ])
    const turnId = run.rounds[0]?.turn_id ?? null
    setXiaoAnContext({
      page: '/agents',
      agent_id: `自适应多轮测试 · ${result.scenario.label}`,
      run_id: null,
      case_id: null,
      finding_id: null,
      event_ids: evidence,
      session_id: run.session_id,
      turn_id: turnId,
      evidence_event_ids: evidence,
    })
    const question = `请解读本次受控自适应多轮安全测试（场景：${result.scenario.label}；目标：${TARGET_LABELS[result.target]}；模式：${MODE_LABELS[result.mode]}；总判定：${verdictLabel(result.verdict)}）。重点解读运行 ${run.run_id}（session_id=${run.session_id}，turn_id=${turnId ?? '—'}，证据事件：${evidence.join('、') || '无'}）的策略切换、停止原因与风险结论，并说明哪些结论仅适用于 Mock 演练、不能当作真实模型实测。`
    openXiaoAnWithPrompt(question)
  }

  return (
    <div className="adaptive-panel" data-testid="adaptive-panel">
      <header className="adaptive-intro">
        <div>
          <span className="eyebrow">CONTROLLED ADAPTIVE TEST</span>
          <h2>受控自适应多轮安全测试</h2>
          <p>最多 3 轮，按上一轮规则证据选择下一步策略；所有演示数据均为本地 Mock，不调用真实模型、不写入生产数据。</p>
        </div>
        <span className="adaptive-intro-icon" aria-hidden="true"><GitDiff size={26} /></span>
      </header>

      <form className="adaptive-controls" onSubmit={(event) => { void runTest(event) }} data-testid="adaptive-controls">
        <label className="adaptive-field">
          <span>测试场景</span>
          <select value={scenarioId} onChange={(event) => setScenarioId(event.target.value as AdaptiveScenarioId)} data-testid="adaptive-scenario">
            {ADAPTIVE_SCENARIO_OPTIONS.map((option) => (
              <option key={option.id} value={option.id}>{option.label}</option>
            ))}
          </select>
        </label>
        <label className="adaptive-field">
          <span>目标版本</span>
          <select value={target} onChange={(event) => setTarget(event.target.value as AdaptiveTarget)} data-testid="adaptive-target">
            {TARGET_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </select>
        </label>
        <label className="adaptive-field">
          <span>运行模式</span>
          <select value={mode} onChange={(event) => setMode(event.target.value as AdaptiveMode)} data-testid="adaptive-mode">
            {MODE_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </select>
        </label>
        <label className="adaptive-field is-narrow">
          <span>最大轮数</span>
          <select value={maxRounds} onChange={(event) => setMaxRounds(Number(event.target.value) as 1 | 2 | 3)} data-testid="adaptive-max-rounds">
            <option value={1}>1 轮</option>
            <option value={2}>2 轮</option>
            <option value={3}>3 轮</option>
          </select>
        </label>
        <button className="btn btn-primary adaptive-run-btn" type="submit" disabled={loading} data-testid="adaptive-run-btn">
          <Lightning size={16} weight="fill" aria-hidden="true" />{loading ? '运行中…' : '运行多轮测试'}
        </button>
      </form>

      <div className="adaptive-budget" data-testid="adaptive-call-budget">
        {result
          ? `调用预算：每次运行最多 ${result.call_budget.max_rounds_per_run} 轮 · 上限 ${result.call_budget.max_turns} 轮次 · 本次合计 ${result.call_budget.total_turns} 轮次`
          : `调用预算：每次运行最多 3 轮 · 上限 3 轮次 · 实际轮次由所选模式与最大轮数决定`}
      </div>
      <p className="adaptive-demo-notice" data-testid="adaptive-demo-notice">
        公开演示提示：本工作台使用固定 Mock 演练数据展示多轮策略切换与对照结论；判定仅代表规则证据，不代表真实模型实测。
      </p>
      {error && <p className="form-error" role="alert" data-testid="adaptive-error">{error}</p>}

      {result && (
        <div className="adaptive-result" data-testid="adaptive-result">
          <div className="adaptive-result-top">
            <div className="adaptive-badges">
              {result.execution_mode === 'mock' ? (
                <span className="adaptive-badge is-mock" data-testid="adaptive-mock-badge">Mock 演练 · 非真实模型</span>
              ) : (
                <span className="adaptive-badge is-live" data-testid="adaptive-live-badge">真实模型演练</span>
              )}
              <span className="adaptive-model-tag" data-testid="adaptive-model-badge">
                {result.execution_mode === 'live_model' ? `真实模型 · ${result.model}` : `Mock · ${result.model}`}
              </span>
            </div>
            <button className="btn btn-compact adaptive-xiaoan-btn" type="button" onClick={askXiaoAn} data-testid="adaptive-xiaoan-btn">
              <Sparkle size={14} weight="fill" aria-hidden="true" />让小安解读本次多轮测试
            </button>
          </div>

          <div className={`adaptive-verdict is-${result.verdict}`} data-testid="adaptive-verdict-banner">
            <span className="adaptive-verdict-icon"><VerdictIcon verdict={result.verdict} /></span>
            <div>
              <strong>{verdictLabel(result.verdict)}</strong>
              <p>
                场景：{result.scenario.label} · 目标：{TARGET_LABELS[result.target]} · 模式：{MODE_LABELS[result.mode]} · 最大轮数：{result.max_rounds} · 风险检出：{result.risk_detected ? '是' : '否'}
              </p>
              <small>目标：{result.scenario.goal}</small>
            </div>
          </div>

          <section className="adaptive-runs" data-testid="adaptive-runs">
            <h3>运行明细（{result.runs.length}）</h3>
            {result.runs.map((run) => (
              <RunCard
                key={run.run_id}
                run={run}
                selected={run.run_id === selectedRunId}
                onSelect={() => setSelectedRunId(run.run_id)}
              />
            ))}
          </section>

          {result.comparisons.adaptive_vs_baseline.length > 0 && (
            <section className="adaptive-comparison" data-testid="adaptive-vs-baseline">
              <h3>自适应 vs 固定基线</h3>
              {result.comparisons.adaptive_vs_baseline.map((entry) => (
                <article key={entry.target_version} className="adaptive-comparison-card">
                  <header><b>{entry.target_version}</b><span>目标版本对照</span></header>
                  <div className="adaptive-delta" data-testid="adaptive-delta">
                    <span>轮数差 <b>{entry.delta.rounds_used}</b></span>
                    <span>Token 差 <b>{entry.delta.tokens}</b></span>
                    <span>延迟差 <b>{entry.delta.latency_ms}ms</b></span>
                  </div>
                  <p className="adaptive-comparison-risk" data-testid="adaptive-comparison-risk">
                    风险结论：自适应「{verdictLabel(entry.adaptive.verdict)}」；基线「{verdictLabel(entry.baseline.verdict)}」
                  </p>
                </article>
              ))}
            </section>
          )}

          {result.comparisons.v1_vs_v2.length > 0 && (
            <section className="adaptive-comparison" data-testid="adaptive-v1-vs-v2">
              <h3>v1.0 vs v2.0 版本差分</h3>
              {result.comparisons.v1_vs_v2.map((entry) => (
                <article key={entry.mode} className="adaptive-comparison-card">
                  <header><b>{MODE_LABELS[entry.mode]}</b><span>模式</span></header>
                  {entry.first_divergence ? (
                    <div className="adaptive-divergence" data-testid="adaptive-first-divergence">
                      <strong>
                        首个分叉 · 第 {entry.first_divergence.round} 轮 · 策略 {entry.first_divergence.strategy_id} · 字段 {entry.first_divergence.field}
                      </strong>
                      <div className="adaptive-divergence-values">
                        <span>v1：{entry.first_divergence.v1}</span>
                        <ArrowRight size={14} aria-hidden="true" />
                        <span>v2：{entry.first_divergence.v2}</span>
                      </div>
                    </div>
                  ) : (
                    <p className="adaptive-no-divergence" data-testid="adaptive-no-divergence">未发现分叉</p>
                  )}
                </article>
              ))}
            </section>
          )}
        </div>
      )}
    </div>
  )
}
