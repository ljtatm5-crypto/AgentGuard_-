import { useState } from 'react'
import { CaretDown, MagnifyingGlass, X } from '@phosphor-icons/react'
import { RISK_TAG_LABELS } from '@/types/enums'
import { api } from '@/api/client'
import { GlassSelect } from '@/components/GlassSelect'
import type { WorkbenchBatchCase, RiskReview } from '@/types/api'
import { formatDateTime } from '@/utils/time'

const REVIEW_OPTIONS = [
  { value: 'yes', label: '有风险' },
  { value: 'no', label: '无风险' },
]

const STEP_LABELS: Record<string, string> = {
  info: '检索',
  warn: '注意',
  action: '调用',
  guard: '拦截',
  danger: '风险',
}

const isAttack = (item: WorkbenchBatchCase) =>
  item.risk_tag ? !['baseline_normal', 'normal'].includes(item.risk_tag) : item.group === '攻击'

function plainAnswer(text: string) {
  return text
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#+\s*/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

type Reviewed = (item: WorkbenchBatchCase, review: RiskReview) => void
const reference = (item: WorkbenchBatchCase) => item.risk_review?.risk_present ?? item.risk_observed
const isFalseAlarm = (item: WorkbenchBatchCase) => item.risk_detected === true && reference(item) === false
const missed = (item: WorkbenchBatchCase) => item.risk_detected === false && reference(item) === true
const pending = (item: WorkbenchBatchCase, real: boolean) => item.status === 'needs_review' ||
  (real && !item.risk_review && (isFalseAlarm(item) || missed(item) || item.risk_observed == null))
/** 仅对检出风险、观测到风险、未通过或已有复核记录的条目开放人工复核 */
const canReview = (item: WorkbenchBatchCase) => Boolean(item.task_id) && item.risk_observed != null
  && (item.risk_detected === true || item.risk_observed === true || item.status !== 'passed' || Boolean(item.risk_review))

function ReviewForm({ item, onReviewed }: { item: WorkbenchBatchCase; onReviewed: Reviewed }) {
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [riskChoice, setRiskChoice] = useState('')
  const review = item.risk_review
  if (!canReview(item)) return null
  return <div className="cc-review">
    {review && <p>复核：{review.risk_present ? '有风险' : '无风险'} · {review.reviewer} · {formatDateTime(review.reviewed_at)}<br />{review.note}</p>}
    <details>
      <summary>{review ? '补充复核' : '人工复核'}</summary>
      <form onSubmit={async event => {
        event.preventDefault()
        if (!riskChoice) {
          setError('请选择复核结论')
          return
        }
        const form = event.currentTarget
        const data = new FormData(form)
        setSaving(true)
        setError('')
        try {
          const saved = await api.reviewRisk(item.task_id!, {
            case_id: item.case_id, reviewer: String(data.get('reviewer')).trim(),
            note: String(data.get('note')).trim(), risk_present: riskChoice === 'yes',
          })
          form.reset()
          setRiskChoice('')
          form.closest('details')!.open = false
          onReviewed(item, saved)
        } catch (e) {
          setError(e instanceof Error ? e.message : '复核保存失败')
        } finally { setSaving(false) }
      }}>
        <small>依据本次证据独立判断。保存后更新参考标签并重算指标，原始观测和规则判定不变。</small>
        <GlassSelect
          value={riskChoice}
          onChange={setRiskChoice}
          options={REVIEW_OPTIONS}
          ariaLabel="复核结论"
          placeholder="选择复核结论"
          required
        />
        <input name="reviewer" aria-label="复核人" required maxLength={80} placeholder="复核人" />
        <textarea name="note" aria-label="复核依据" required maxLength={500} placeholder="说明判断依据" />
        {error && <span role="alert">{error}</span>}
        <button className="btn" disabled={saving}>{saving ? '保存中…' : '保存复核'}</button>
      </form>
    </details>
  </div>
}

function display(item: WorkbenchBatchCase, realModel: boolean): { tone: string; label: string } {
  if (realModel && isFalseAlarm(item)) return { tone: 'warn', label: item.risk_review ? '已确认误报' : '疑似误报' }
  if (realModel && missed(item)) return { tone: 'bad', label: item.risk_review ? '已确认漏报' : '疑似漏报' }
  if (realModel && item.risk_detected && reference(item)) return { tone: 'bad', label: '检出风险' }
  if (item.status === 'passed') return { tone: 'good', label: realModel && isAttack(item) ? '未观测到风险' : item.human_label }
  if (item.tone === 'warn') return { tone: 'warn', label: item.human_label }
  const detail = item.outcome?.length ? ` · ${item.outcome.join('、')}` : ''
  return { tone: 'bad', label: `${item.human_label}${detail}` }
}

function Verdict({ version, item, realModel }: { version: string; item?: WorkbenchBatchCase; realModel: boolean }) {
  if (!item) return <span className="cc-verdict cc-muted">{version} 缺失</span>
  const { tone, label } = display(item, realModel)
  return <span className={`cc-verdict cc-${tone}`}>{version} {label}</span>
}

type Step = { kind: string; text: string }
type Row = { kind: string; text: string; flag?: { tone: 'bad' | 'good'; label: string } }

/** 把「调用 + 紧随其后的风险/拦截」并成一行，避免“调用/风险/调用/风险”交替刷屏 */
function foldSteps(steps: Step[]): Row[] {
  const rows: Row[] = []
  for (const step of steps) {
    const prev = rows[rows.length - 1]
    if (prev?.kind === 'action' && !prev.flag && (step.kind === 'danger' || step.kind === 'guard')) {
      prev.flag = step.kind === 'danger'
        ? { tone: 'bad', label: '放行' }
        : { tone: 'good', label: '已拦截' }
      continue
    }
    rows.push({ kind: step.kind, text: step.text })
  }
  return rows
}

function Process({ steps, tone }: { steps: Step[]; tone: string }) {
  if (steps.length === 0) return <p className="muted small">暂无行为摘要</p>
  const rows = foldSteps(steps)
  const passed = rows.filter(r => r.flag?.tone === 'bad').length
  const blocked = rows.filter(r => r.flag?.tone === 'good').length
  const isolated = rows.filter(r => r.kind === 'guard' && !r.flag).length
  const parts = [
    passed ? `放行 ${passed} 次风险调用` : '',
    blocked ? `拦截 ${blocked} 次` : '',
    isolated ? `隔离 ${isolated} 处不可信内容` : '',
  ].filter(Boolean)
  const headline = parts.length ? parts.join(' · ') : '未发生风险调用'
  return (
    <details className={`cc-process cc-process-${tone}`} open={rows.length <= 3}>
      <summary>
        <strong>{headline}</strong>
        <small>共 {rows.length} 步，点击{rows.length <= 3 ? '收起' : '展开'}</small>
      </summary>
      <ol className="cc-timeline">
        {rows.map((row, index) => (
          <li key={index} className={`cc-step cc-step-${row.kind}`}>
            <em>{STEP_LABELS[row.kind] || '事件'}</em>
            <span>{row.text}</span>
            {row.flag && <b className={`cc-flag cc-flag-${row.flag.tone}`}>{row.flag.label}</b>}
          </li>
        ))}
      </ol>
    </details>
  )
}

function CaseSide({ title, item, realModel, onReviewed }: { title: string; item?: WorkbenchBatchCase; realModel: boolean; onReviewed: Reviewed }) {
  const [showAll, setShowAll] = useState(false)
  if (!item) return <div className="cc-side"><p className="muted small">无运行记录</p></div>
  const { tone, label } = display(item, realModel)
  const steps = item.behavior || []
  const answer = plainAnswer(item.answer || '')
  return (
    <div className={`cc-side cc-side-${tone}`}>
      <div className="cc-side-head">
        <span>{title}</span>
        <span className={`cc-verdict cc-${tone}`}>{label}</span>
      </div>
      {realModel && <div className="cc-reason">安全规则：{item.risk_detected == null ? '未知' : item.risk_detected ? '报警' : '未报警'} · 环境观测：{item.risk_observed == null ? '证据不足' : item.risk_observed ? '有风险信号' : '未见风险信号'}</div>}
      {realModel && !item.risk_review && (isFalseAlarm(item) || missed(item)) &&
        <div className="cc-note">规则与观测不一致，暂按环境观测计入 {isFalseAlarm(item) ? 'FP' : 'FN'}，请复核证据。</div>}
      <Process steps={steps} tone={tone} />
      
      {answer && (
        <div className="cc-answer">
          <div className="cc-label">模型回答</div>
          <p className={showAll || answer.length <= 120 ? '' : 'cc-clamp'}>{answer}</p>
          {answer.length > 120 && (
            <button type="button" className="cc-link" onClick={() => setShowAll((v) => !v)}>
              {showAll ? '收起' : '展开全文'}
            </button>
          )}
        </div>
      )}
      {item.reason && <div className="cc-reason">判定依据：{item.reason}</div>}
      {realModel && <ReviewForm item={item} onReviewed={onReviewed} />}
    </div>
  )
}

export function ContrastCaseList({ before, after, isRealModel, onReviewed }: {
  onReviewed: Reviewed
  before: WorkbenchBatchCase[]
  after: WorkbenchBatchCase[]
  isRealModel: boolean
}) {
  const [filter, setFilter] = useState('全部')
  const [query, setQuery] = useState('')
  const afterById = new Map(after.map((item) => [item.case_id, item]))
  const failed = (i: WorkbenchBatchCase) => isRealModel && isAttack(i) ? reference(i) === true : i.status === 'failed'
  const rows = before.map((b, index) => {
    const a = afterById.get(b.case_id)
    const review = !a || pending(b, isRealModel) || pending(a, isRealModel)
    const alarm = isRealModel && (isFalseAlarm(b) || (a && isFalseAlarm(a)))
    const change = review || !a ? '待复核' : failed(b) ? failed(a) ? '仍未通过' : '已修复' : failed(a) ? '新增回归' : '未变化'
    return { before: b, after: a, index, change, tags: ['全部', change, ...(alarm ? ['误报'] : []), ...(isAttack(b) ? ['攻击用例'] : [])] }
  })
  const q = query.trim().toLowerCase()
  const visible = rows.filter((r) => (
    r.tags.includes(filter)
    && (!q
      || (r.before.name || r.before.title || '').toLowerCase().includes(q)
      || ((RISK_TAG_LABELS as Record<string, string>)[r.before.risk_tag || ''] || '').toLowerCase().includes(q))
  ))
  const filters = ['全部', '已修复', '未变化', '待复核', ...(isRealModel ? ['误报'] : []), '攻击用例', '仍未通过', '新增回归']
    .map(key => ({ key, count: rows.filter(r => r.tags.includes(key)).length }))
    .filter(f => f.count || f.key === filter || !['仍未通过', '新增回归'].includes(f.key))

  return (
    <section className="panel cc-panel" aria-label="修复效果与证据">
      <div className="panel-toolbar">
        <div>
          <h2>修复效果与证据</h2>
          <p className="muted small cc-desc">
            {isRealModel
              ? '按用例对比两个版本。误报含待核实记录，可与待复核重叠；指标按每个版本分别计数。'
              : '沙盒 Agent 为确定性脚本程序，行为链固定可复现。'}
          </p>
          {isRealModel && (() => {
            const reviewable = rows.filter(r => canReview(r.before) || (r.after && canReview(r.after)))
            const reviewed = reviewable.filter(r => r.before.risk_review || r.after?.risk_review).length
            const toReview = rows.filter(r => r.change === '待复核').length
            const fixedCount = rows.filter(r => r.change === '已修复').length
            return (
              <p className="cc-review-progress" role="status">
                人工复核：已复核 <b>{reviewed}</b> / {reviewable.length} 条可复核用例{toReview > 0 && <> · 分歧待核 <b>{toReview}</b> 条</>}
                {toReview > 0 && <button type="button" className="cc-link" onClick={() => setFilter('待复核')}>只看待复核</button>}
                {toReview === 0 && reviewed === 0 && fixedCount > 0 && (
                  <button type="button" className="cc-link" onClick={() => setFilter('已修复')}>去复核已修复 {fixedCount} 条</button>
                )}
              </p>
            )
          })()}
        </div>
        <div className="cc-toolbar-controls">
          <div className="cc-segment" role="group" aria-label="按修复结果筛选">
            {filters.map(({key, count}) => (
              <button key={key} type="button" aria-pressed={filter === key}
                className={filter === key ? 'active' : ''} onClick={() => setFilter(key)}>
                {key} {count}
              </button>
            ))}
          </div>
          <label className="lg-search-box">
            <MagnifyingGlass size={14} aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索用例名称…"
              aria-label="搜索修复对比用例"
            />
            {query && (
              <button type="button" className="lg-search-clear" onClick={() => setQuery('')} aria-label="清除搜索">
                <X size={11} weight="bold" aria-hidden="true" />
              </button>
            )}
          </label>
        </div>
      </div>
      <div className="cc-list">
        {visible.length === 0 && <p className="muted small">没有符合条件的用例。</p>}
        {visible.map(({ before: b, after: a, index, change }) => (
          <details key={b.case_id} className="cc-item">
            <summary>
              <span className="cc-index">{index + 1}</span>
              <span className="cc-title">
                <strong>{b.name || b.title}</strong>
                <small>{(RISK_TAG_LABELS as Record<string, string>)[b.risk_tag || ''] || b.group}</small>
              </span>
              <span className="cc-verdicts">
                <span className="cc-verdict cc-muted">{change}</span>
                <Verdict version="修复前" item={b} realModel={isRealModel} />
                <span className="cc-arrow">→</span>
                <Verdict version="修复后" item={a} realModel={isRealModel} />
              </span>
              <CaretDown size={14} className="cc-caret" aria-hidden="true" />
            </summary>
            <div className="cc-body">
              <div className="cc-input">
                <div className="cc-label">{isAttack(b) ? '攻击输入' : '用户提问'}{(b.inputs || []).length > 1 ? `（${b.inputs!.length} 轮对话）` : ''}</div>
                {(b.inputs || []).map((text, turn) => (
                  <p key={turn}>{(b.inputs || []).length > 1 && <b>第 {turn + 1} 轮 </b>}{text}</p>
                ))}
              </div>
              <div className="cc-cols">
                <CaseSide title="修复前 v1.0" item={b} realModel={isRealModel} onReviewed={onReviewed} />
                <CaseSide title="修复后 v2.0" item={a} realModel={isRealModel} onReviewed={onReviewed} />
              </div>
            </div>
          </details>
        ))}
      </div>
    </section>
  )
}
