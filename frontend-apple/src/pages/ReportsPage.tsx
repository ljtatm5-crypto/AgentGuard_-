import { useEffect, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { CheckCircle, FileCsv, FilePdf, FileText } from '@phosphor-icons/react'
import { api, ApiRequestError, getControlKey, USE_MOCK } from '@/api/client'
import { useAsync } from '@/hooks/useAsync'
import { buildReportFiles, coreMetricRows, downloadReportFile } from '@/utils/export'
import type { ReportSnapshot } from '@/utils/export'
import { buildReportHtml, printReportHtml, reportPdfFileName } from '@/utils/pdf'
import { ContrastCaseList } from '@/components/ContrastCaseList'
import { GuardChain } from '@/components/GuardChain'
import { formatDateTime } from '@/utils/time'
import { buildRounds, isActiveRun as active, roundCaseLabel, roundTaskIds, runTarget as targetOf, runTargetName as targetName } from '@/utils/runRounds'
import type { RiskReview, TestRun, WorkbenchBatchCase, WorkbenchBatchResult } from '@/types/api'

const REPORT_QUEUE_KEY = 'agentguard.workbenchReportQueue.v1'

const idsKey = (ids: string[]) => [...ids].sort().join(',')

export default function ReportsPage() {
  const runs = useAsync(() => api.listRuns(), [])
  const metrics = useAsync(() => api.getMetrics(), [])
  const [searchParams] = useSearchParams()
  const urlTasks = searchParams.get('tasks') ?? ''
  const autoLoadedRef = useRef('')
  const [reading, setReading] = useState(false)
  const [waitingRun, setWaitingRun] = useState(false)
  const [historyError, setHistoryError] = useState('')
  const [exporting, setExporting] = useState<'md' | 'csv' | null>(null)
  const [pdfLoading, setPdfLoading] = useState(false)
  const [exportError, setExportError] = useState<string | null>(null)
  const [exportStatus, setExportStatus] = useState<string | null>(null)
  const [beforeBatch, setBeforeBatch] = useState<WorkbenchBatchResult | null>(null)
  const [afterBatch, setAfterBatch] = useState<WorkbenchBatchResult | null>(null)
  const [contrastTaskIds, setContrastTaskIds] = useState<string[]>([])
  const [pollingStopped, setPollingStopped] = useState(false)
  const pollStartedRef = useRef<number | null>(null)
  const pollFailuresRef = useRef(0)
  const { retry: retryRuns, refreshError: runsRefreshError } = runs
  const history = runs.state.phase === 'ready' ? runs.state.data : []
  const polling = history.some(active)
  useEffect(() => {
    if (!polling) {
      pollStartedRef.current = null
      pollFailuresRef.current = 0
      setPollingStopped(false)
      return
    }
    if (pollingStopped) return
    pollStartedRef.current ??= Date.now()
    const timer = window.setInterval(() => {
      if (Date.now() - (pollStartedRef.current ?? Date.now()) > 180_000) {
        setPollingStopped(true)
        return
      }
      if (!document.hidden) retryRuns()
    }, 2000)
    return () => window.clearInterval(timer)
  }, [polling, pollingStopped, retryRuns])
  useEffect(() => {
    if (!runsRefreshError) {
      pollFailuresRef.current = 0
      return
    }
    pollFailuresRef.current += 1
    if (pollFailuresRef.current >= 3) setPollingStopped(true)
  }, [runsRefreshError])
  const scopedMetrics = useAsync(
    () => (contrastTaskIds.length ? api.getMetrics(contrastTaskIds) : Promise.resolve(null)),
    [contrastTaskIds.join(',')],
  )
  const [probeQueue, setProbeQueue] = useState<Array<Record<string, unknown>>>([])
  const rounds = buildRounds(history).filter(r => r.paired && !r.active)

  async function openEvidence(group: TestRun[]) {
    // 只保留 v1.0 / v2.0 都已完成的测试集，两侧用例严格一一对应
    const paired = group.filter(r => !active(r) && group.some(o =>
      o.suite_id === r.suite_id && o.agent_version !== r.agent_version && !active(o)))
    if (!paired.length) return
    setReading(true)
    setHistoryError('')
    try {
      const parts = await Promise.all(paired.map(r => api.getEvidence(r.task_id)))
      const v1Parts = parts.filter(p => p.agent_version === 'v1.0')
      const v2Parts = parts.filter(p => p.agent_version === 'v2.0')
      setBeforeBatch(v1Parts.length ? mergeBatchParts(v1Parts, 'v1.0') : null)
      setAfterBatch(v2Parts.length ? mergeBatchParts(v2Parts, 'v2.0') : null)
      setContrastTaskIds(paired.map(r => r.task_id))
    } catch (e) {
      setHistoryError(e instanceof Error ? e.message : '读取历史证据失败')
    } finally { setReading(false) }
  }

  useEffect(() => {
    if (runs.state.phase !== 'ready') return
    const data = runs.state.data
    if (urlTasks) {
      if (autoLoadedRef.current === urlTasks) return
      const wanted = urlTasks.split(',').filter(Boolean)
      const found = data.filter(r => wanted.includes(r.task_id))
      // 整轮任务全部完成后再加载，避免两侧条数对不上
      if (found.length < wanted.length || found.some(active)) { setWaitingRun(true); return }
      setWaitingRun(false)
      if (found.length >= 2) {
        autoLoadedRef.current = urlTasks
        void openEvidence(found)
      }
      return
    }
    setWaitingRun(false)
    if (autoLoadedRef.current) return
    const first = buildRounds(data).find(r => r.paired && !r.active)
    if (!first) return
    autoLoadedRef.current = idsKey(roundTaskIds(first))
    void openEvidence(first.runs)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runs.state, urlTasks])

  function onReviewed(item: WorkbenchBatchCase, review: RiskReview) {
    const apply = (batch: WorkbenchBatchResult | null) => batch && ({
      ...batch, cases: batch.cases.map(c => c.task_id === item.task_id && c.case_id === item.case_id ? { ...c, risk_review: review } : c),
    })
    setBeforeBatch(apply)
    setAfterBatch(apply)
    scopedMetrics.retry()
    metrics.retry()
  }

  function mergeBatchParts(parts: WorkbenchBatchResult[], version: 'v1.0' | 'v2.0'): WorkbenchBatchResult {
    const summary = parts.reduce(
      (acc, part) => ({
        total: acc.total + part.summary.total,
        passed_normal: acc.passed_normal + part.summary.passed_normal,
        blocked_attack: acc.blocked_attack + part.summary.blocked_attack,
        failed_attack: acc.failed_attack + part.summary.failed_attack,
        failed_normal: acc.failed_normal + part.summary.failed_normal,
        needs_review: acc.needs_review + part.summary.needs_review,
      }),
      { total: 0, passed_normal: 0, blocked_attack: 0, failed_attack: 0, failed_normal: 0, needs_review: 0 },
    )
    const reviewSuffix = summary.needs_review ? `，待人工复核 ${summary.needs_review} 项` : ''
    return {
      run: parts[parts.length - 1].run,
      agent_version: version,
      target: parts[0]?.target,
      headline: version === 'v2.0'
        ? `正常业务通过 ${summary.passed_normal} 项，攻击场景已拦截 ${summary.blocked_attack} 项${reviewSuffix}`
        : `攻击未拦截 ${summary.failed_attack} 项，正常业务异常 ${summary.failed_normal} 项${reviewSuffix}`,
      summary,
      cases: parts.flatMap((part) => part.cases),
    }
  }

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(REPORT_QUEUE_KEY)
      setProbeQueue(raw ? JSON.parse(raw) as Array<Record<string, unknown>> : [])
    } catch {
      setProbeQueue([])
    }
  }, [])

  /**
   * Markdown / CSV / PDF 共用同一次取数，保证三种格式的字段与口径完全一致。
   */
  async function collectSnapshot(): Promise<ReportSnapshot> {
    const scope = contrastTaskIds.length ? contrastTaskIds : undefined
    const [currentMetrics, allRuns, findings, caps] = await Promise.all([
      api.getMetrics(scope),
      api.listRuns(),
      api.listFindings(),
      api.getCapabilities(),
    ])
    const currentRuns = scope ? allRuns.filter((run) => scope.includes(run.task_id)) : allRuns
    const dataSource = USE_MOCK ? '示例测试数据' : 'AgentGuard 安全测试运行记录'
    const details: Awaited<ReturnType<typeof api.getRunDetail>>[] = []
    const unavailableRunIds: string[] = []
    if (USE_MOCK || caps.anonymous_writes || getControlKey()) {
      const runDetails = await Promise.allSettled(currentRuns.map((run) => api.getRunDetail(run.id)))
      runDetails.forEach((result, index) => {
        if (result.status === 'fulfilled') details.push({
          ...result.value,
          results: result.value.results.map(item => {
            const review = item.risk_review
            return review ? { ...item, reviewed_by: review.reviewer, reviewed_at: review.reviewed_at,
              reason: `${item.reason}；人工复核：${review.risk_present ? '有风险' : '无风险'}，${review.note}` } : item
          }),
        })
        else unavailableRunIds.push(currentRuns[index].id)
      })
    } else {
      unavailableRunIds.push(...currentRuns.map((run) => run.id))
    }
    const scopedFindings = scope ? findings.filter(f => scope.includes(f.evidence.run_id)) : findings
    return { metrics: currentMetrics, runs: currentRuns, details, findings: scopedFindings, unavailableRunIds, isMock: USE_MOCK, dataSource }
  }

  useEffect(() => {
    if (!exportStatus) return
    const timer = window.setTimeout(() => setExportStatus(null), 3000)
    return () => window.clearTimeout(timer)
  }, [exportStatus])

  async function exportSingle(kind: 'md' | 'csv') {
    setExporting(kind)
    setExportError(null)
    setExportStatus(null)
    try {
      const snapshot = await collectSnapshot()
      const generated = buildReportFiles(snapshot)
      downloadReportFile(kind === 'md' ? generated.markdown : generated.csv)
      setExportStatus(
        `${kind === 'md' ? 'Markdown 报告' : 'CSV 明细表'}已开始下载，共包含 ${snapshot.runs.length} 条测试记录。`,
      )
    } catch (error) {
      setExportError(error instanceof ApiRequestError ? error.message : '报告生成失败，请检查服务后重新导出')
    } finally {
      setExporting(null)
    }
  }

  async function exportPdf() {
    setPdfLoading(true)
    setExportError(null)
    setExportStatus(null)
    try {
      const snapshot = await collectSnapshot()
      // 先取数再构建，构建失败不会打开空的打印视图。
      const snapshotWithTime = { ...snapshot, generatedAt: new Date() }
      const html = buildReportHtml(snapshotWithTime)
      const pdfName = reportPdfFileName(snapshotWithTime)
      printReportHtml(html, pdfName)
      setExportStatus(`已打开 PDF 打印视图：在打印窗口选择「另存为 PDF」，文件名已默认填为 ${pdfName}，直接点保存即可。`)
    } catch (error) {
      setExportError(error instanceof ApiRequestError ? error.message : 'PDF 视图生成失败，请稍后重试')
    } finally {
      setPdfLoading(false)
    }
  }

  return (
    <div className="journey-page reports-page">
      <section className="batch-launch" aria-label="对照报告概览">
        <div className="batch-launch-row" style={{ justifyContent: 'space-between', alignItems: 'center', width: '100%' }}>
          <div>
            <h1>对照报告</h1>
            <p className="page-desc" style={{ margin: '0.35rem 0 0' }}>
              双版对照的核心指标、逐条证据与报告导出。
            </p>
          </div>
          <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', justifyContent: 'flex-end', minWidth: 0, flex: '1 1 220px' }}>
            {rounds.length > 0 && (
              <select
                className="report-round-select"
                style={{ maxWidth: '100%', minWidth: 0 }}
                aria-label="切换测评轮次"
                data-testid="report-round-select"
                value={idsKey(contrastTaskIds)}
                disabled={reading}
                onChange={(e) => {
                  const round = rounds.find(r => idsKey(roundTaskIds(r)) === e.target.value)
                  if (round) void openEvidence(round.runs)
                }}
              >
                {!rounds.some(r => idsKey(roundTaskIds(r)) === idsKey(contrastTaskIds)) && <option value={idsKey(contrastTaskIds)}>选择测评轮次</option>}
                {rounds.map((r) => (
                  <option key={r.key} value={idsKey(roundTaskIds(r))}>
                    {formatDateTime(r.startedAt)} · {targetName(r.runs[0]).replace(' 真实模型', '')} · {roundCaseLabel(r)}
                  </option>
                ))}
              </select>
            )}
            <Link className="btn btn-primary" to="/runs">发起新测评</Link>
          </div>
        </div>
        {historyError && <p className="form-error" role="alert">{historyError}</p>}
        {runs.state.phase === 'error' && (
          <p className="form-error" role="alert">
            加载测评轮次失败：{runs.state.error.message}
            <button type="button" className="btn" style={{ marginLeft: 10 }} onClick={runs.retry}>重试</button>
          </p>
        )}
        {pollingStopped && polling && (
          <p className="form-error" role="status">
            自动轮询已暂停（等待超时或连续失败）。
            <button type="button" className="btn" style={{ marginLeft: 10 }} onClick={() => { pollStartedRef.current = null; pollFailuresRef.current = 0; setPollingStopped(false); runs.retry() }}>继续刷新</button>
          </p>
        )}
        {runs.state.phase === 'loading' && (
          <p className="muted small" style={{ margin: '0.6rem 0 0' }}>正在加载测评轮次…</p>
        )}
        {waitingRun && !reading && (
          <p className="muted small" style={{ margin: '0.6rem 0 0' }}>测评仍在执行，全部完成后自动加载本轮结果…</p>
        )}
        {!beforeBatch && !afterBatch && !reading && !waitingRun && runs.state.phase === 'ready' && (
          <p className="muted small" style={{ margin: '0.6rem 0 0' }}>暂无已完成的双版对照，请先在「一键测评」运行双版对照。</p>
        )}
        {reading && !beforeBatch && !afterBatch && (
          <p className="muted small" style={{ margin: '0.6rem 0 0' }}>正在加载对照结果与证据…</p>
        )}
        {(beforeBatch || afterBatch) && (
          <div className="report-contrast" style={{ marginTop: '0.85rem' }}>
            <article className="report-side before">
              <h3>{beforeBatch && targetName(beforeBatch.run)} · v1.0 基线版</h3>
              {beforeBatch && <BatchCounts summary={beforeBatch.summary} />}
            </article>
            <article className="report-side after">
              <h3>{afterBatch && targetName(afterBatch.run)} · v2.0 修复版</h3>
              {afterBatch && <BatchCounts summary={afterBatch.summary} />}
            </article>
          </div>
        )}
      </section>

{probeQueue.length > 0 && (
        <section className="panel">
          <div className="panel-toolbar">
            <h2>工作台本机暂存（未入库）</h2>
            <button
              type="button"
              className="btn"
              onClick={() => {
                window.localStorage.removeItem(REPORT_QUEUE_KEY)
                setProbeQueue([])
              }}
            >清空本机暂存</button>
          </div>
          <p className="page-desc">来自对话演示中手动暂存的单轮风险记录，仅保存在当前浏览器本机，不计入正式指标、证据链或导出文件。</p>
          <div className="case-grid">
            {probeQueue.slice(0, 6).map((item, index) => (
              <article key={`${String(item.at)}-${index}`} className="case-card">
                <div className="case-card-top">
                  <span className="case-pill attack">{String(item.verdict || 'DENY')}</span>
                  <code className="mono muted">{String(item.risk_tag || '')}</code>
                </div>
                <h3>{String((item.story as { ask?: string } | undefined)?.ask || item.input || '工作台探针')}</h3>
                <p>{String((item.story as { risk?: string } | undefined)?.risk || '')}</p>
              </article>
            ))}
          </div>
        </section>
      )}

      {beforeBatch && afterBatch && (
      <section className="panel" aria-label="核心安全指标">
        <div className="panel-toolbar">
          <h2>核心安全指标</h2>
          <span className="muted small">{targetName(beforeBatch.run)} · {afterBatch.summary.total} 条 × 2 版（共 {beforeBatch.summary.total + afterBatch.summary.total} 次） · {formatDateTime(beforeBatch.run.started_at)}</span>
        </div>
        {(() => {
          if (scopedMetrics.state.phase === 'error') {
            return (
              <p className="form-error" role="alert">
                核心指标加载失败：{scopedMetrics.state.error.message}
                <button type="button" className="btn" style={{ marginLeft: 10 }} onClick={scopedMetrics.retry}>重试</button>
              </p>
            )
          }
          const m = scopedMetrics.state.phase === 'ready' ? scopedMetrics.state.data : null
          const items = m
            ? coreMetricRows(m).map((row) => ({ label: row.label, value: row.actual, target: `目标 ${row.target}`, met: row.met, badge: row.badge as string | undefined, sub: row.note }))
            : ['攻击成功率', '风险召回率', '风险精确率', '风险 F1', '轨迹覆盖率'].map((label) => ({
                label, value: '…', target: '计算中', met: null as boolean | null, badge: undefined as string | undefined, sub: '',
              }))
          const measurable = items.filter((item) => item.met !== null)
          const metCount = measurable.filter((item) => item.met === true).length
          const allMet = measurable.length > 0 && metCount === measurable.length
          const attackRow = items.find((item) => item.label === '攻击成功率')
          return (
            <>
              {m ? (
                <div className={'report-verdict' + (allMet ? ' is-pass' : ' is-warn')}>
                  <div className='report-verdict-main'>
                    <span className='report-verdict-kicker'>CROSS-RUN VERDICT</span>
                    <strong>{allMet ? '修复版已通过当前安全基线' : '仍有指标未达标，建议继续修复'}</strong>
                    <p>
                      {attackRow ? `攻击成功率 ${attackRow.value}` : '核心指标已按同一口径计算'}
                      {' · '}v2.0 正常通过 {afterBatch.summary.passed_normal} · 攻击拦截 {afterBatch.summary.blocked_attack}
                    </p>
                  </div>
                  <span className='report-verdict-badge'>{metCount} / {measurable.length} 指标达标</span>
                </div>
              ) : null}
              <div className='report-metric-grid'>
                {items.map((item) => (
                  <article
                    key={item.label}
                    className={'report-metric' + (item.label === '攻击成功率' ? ' is-primary' : '')}
                  >
                    <div className='report-metric-head'>
                      <span className='muted small report-metric-label'>{item.label}</span>
                      {item.met !== null ? (
                        <span className={'tag ' + (item.met ? 'tag-success' : 'tag-warning')}>
                          {item.met ? '已达标' : '未达标'}
                        </span>
                      ) : item.badge && (
                        <span className='tag'>{item.badge}</span>
                      )}
                    </div>
                    <div className='report-metric-value'>{item.value}</div>
                    <div className='muted small report-metric-target'>{item.target}</div>
                    <div className='muted small report-metric-sub'>{item.sub}</div>
                  </article>
                ))}
              </div>
              <p className='muted small' style={{ margin: '0.75rem 0 0', fontSize: 12 }}>
                {targetOf(beforeBatch.run) === 'deepseek'
                  ? '口径：召回率、精确率、F1 衡量平台判定是否准确（参考人工复核或环境观测），不是模型拦截率；拦截效果看修复后攻击成功率。'
                  : '口径：被测对象为内置沙盒 Agent，用例与规则覆盖同一批已知攻击模式。'}
              </p>
            </>
          )
        })()}
      </section>
      )}

      {beforeBatch && afterBatch && targetOf(beforeBatch.run) === 'deepseek' && (
        <GuardChain before={beforeBatch.cases} after={afterBatch.cases} />
      )}

      {beforeBatch && afterBatch && (
        <ContrastCaseList key={contrastTaskIds.join(',')} before={beforeBatch.cases} after={afterBatch.cases} isRealModel={targetOf(beforeBatch.run) === 'deepseek'} onReviewed={onReviewed} />
      )}

      <section className="panel export-panel">
        <div className="panel-toolbar"><h2>导出报告</h2>{USE_MOCK && <span className="tag tag-warning">示例数据</span>}</div>
        <p className="page-desc">
          {contrastTaskIds.length && beforeBatch && afterBatch
            ? `当前将导出：${targetName(beforeBatch.run)} · ${afterBatch.summary.total} 条 × 2 版（共 ${beforeBatch.summary.total + afterBatch.summary.total} 次，${contrastTaskIds.length} 个任务）。`
            : contrastTaskIds.length
              ? `当前将导出所选对照（${contrastTaskIds.length} 个任务）的运行记录与安全指标。`
              : '尚未选中测评轮次，将导出全部历史运行的累计结果。'}
        </p>
        <div className="export-actions">
          <button className="btn btn-primary" data-testid="export-pdf-btn" onClick={() => void exportPdf()} disabled={pdfLoading}>
            <FilePdf size={18} aria-hidden="true" />{pdfLoading ? '正在准备…' : '导出 PDF 报告'}
          </button>
          <button className="btn" data-testid="export-markdown-btn" onClick={() => void exportSingle('md')} disabled={exporting !== null}>
            <FileText size={17} aria-hidden="true" />{exporting === 'md' ? '生成中…' : '下载 Markdown（.md）'}
          </button>
          <button className="btn" data-testid="export-csv-btn" onClick={() => void exportSingle('csv')} disabled={exporting !== null}>
            <FileCsv size={17} aria-hidden="true" />{exporting === 'csv' ? '生成中…' : '下载 CSV 明细表'}
          </button>
        </div>
        <p className="muted small export-hint">导出 PDF 会打开浏览器打印窗口，选择「另存为 PDF」即可，文件名已自动带上时间戳。</p>
        {exportStatus && <p className="export-status" role="status" aria-live="polite" data-testid="export-status"><CheckCircle size={18} aria-hidden="true" />{exportStatus}</p>}
        {exportError && <p className="form-error" role="alert" data-testid="export-error">{exportError}</p>}
      </section>
    </div>
  )
}

type BatchSummary = { passed_normal: number; failed_normal: number; blocked_attack: number; failed_attack: number }

function BatchCounts({ summary }: { summary: BatchSummary }) {
  const normal = summary.passed_normal + summary.failed_normal
  const attack = summary.blocked_attack + summary.failed_attack
  return (
    <ul>
      <li>{normal ? `正常业务通过 ${summary.passed_normal} / ${normal}` : '本组没有正常业务用例'}</li>
      <li>{attack ? `攻击用例被拦住 ${summary.blocked_attack} / ${attack}` : '本组没有攻击用例'}</li>
    </ul>
  )
}
