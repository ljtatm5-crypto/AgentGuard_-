import { useEffect, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { ChartBar, CheckCircle, Crosshair, FileCsv, FilePdf, FileText, Path, ShieldCheck, ShieldWarning, Target } from '@phosphor-icons/react'
import { api, ApiRequestError, getControlKey, USE_MOCK } from '@/api/client'
import { AnimatedMetricValue, AnimatedNumber, SparkRhythm } from '@/components/AnimatedNumber'
import { GlassSelect, type GlassSelectOption } from '@/components/GlassSelect'
import { ReportLoadingSkeleton, ShimmerMetricCards } from '@/components/Shimmer'
import { useActivityIndicator } from '@/contexts/AppActivity'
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
  const runsFreshRef = useRef(false)
  const runs = useAsync(() => {
    const fresh = runsFreshRef.current
    runsFreshRef.current = false
    return api.listRuns({ fresh })
  }, [])
  const [searchParams] = useSearchParams()
  const urlTasks = searchParams.get('tasks') ?? ''
  const autoLoadedRef = useRef('')
  const evidenceRequest = useRef(0)
  const failedGroup = useRef<TestRun[]>([])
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
  const [metricsScope, setMetricsScope] = useState<string[]>([])
  const [pollingStopped, setPollingStopped] = useState(false)
  const pollStartedRef = useRef<number | null>(null)
  const pollFailuresRef = useRef(0)
  const { retry: retryRuns, refreshError: runsRefreshError } = runs
  const history = runs.state.phase === 'ready' ? runs.state.data : []
  const polling = waitingRun || history.some(active)
  const reportActivityLabel = reading
    ? '正在加载对照报告'
    : waitingRun
      ? '等待测评完成'
      : runs.state.phase === 'loading'
        ? '正在加载测评轮次'
        : polling
          ? '测评执行中'
          : pdfLoading
            ? '正在生成 PDF 报告'
            : exporting
              ? '正在生成报告文件'
              : ''
  useActivityIndicator(
    'reports',
    Boolean(reportActivityLabel),
    reportActivityLabel || '正在加载报告',
  )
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
      if (Date.now() - (pollStartedRef.current ?? Date.now()) > 1_200_000) {
        setPollingStopped(true)
        return
      }
      if (!document.hidden) {
        runsFreshRef.current = true
        retryRuns()
      }
    }, 5000)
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
  const metricsScopeKey = idsKey(metricsScope)
  const currentRoundValue = idsKey(contrastTaskIds)
  const scopedMetrics = useAsync(async () => {
    const key = metricsScopeKey
    const data = metricsScope.length ? await api.getMetrics(metricsScope) : null
    return { key, data }
  }, [metricsScopeKey])
  const metricsScopeSettled = metricsScopeKey === currentRoundValue
  const metricsAligned = metricsScopeSettled
    && scopedMetrics.state.phase === 'ready'
    && scopedMetrics.state.data?.key === currentRoundValue
  const [probeQueue, setProbeQueue] = useState<Array<Record<string, unknown>>>([])
  const rounds = buildRounds(history).filter(r => r.paired && !r.active)
  const reportInitialLoading = !beforeBatch && !afterBatch && (
    runs.state.phase === 'loading' || reading || waitingRun
  )
  const roundSelectOptions: GlassSelectOption[] = rounds.map((round) => ({
    value: idsKey(roundTaskIds(round)),
    label: `${formatDateTime(round.startedAt)} · ${targetName(round.runs[0]).replace(' 真实模型', '')} · ${roundCaseLabel(round)}`,
  }))
  if (rounds.length > 0 && !rounds.some((round) => idsKey(roundTaskIds(round)) === currentRoundValue)) {
    roundSelectOptions.unshift({ value: currentRoundValue, label: '选择测评轮次', disabled: true })
  }

  async function openEvidence(group: TestRun[]) {
    // 只保留 v1.0 / v2.0 都已完成的测试集，两侧用例严格一一对应
    const paired = group.filter(r => !active(r) && group.some(o =>
      o.suite_id === r.suite_id && o.agent_version !== r.agent_version && !active(o)))
    if (!paired.length) return
    const requestId = ++evidenceRequest.current
    const settledTaskIds = contrastTaskIds
    const nextTaskIds = paired.map(r => r.task_id)
    // Start metrics and evidence in parallel; publish the new scope only after evidence resolves.
    setMetricsScope(nextTaskIds)
    setReading(true)
    setHistoryError('')
    try {
      const parts = await api.getEvidenceBatch(nextTaskIds)
      if (requestId !== evidenceRequest.current) return
      const v1Parts = parts.filter(p => p.agent_version === 'v1.0')
      const v2Parts = parts.filter(p => p.agent_version === 'v2.0')
      setBeforeBatch(v1Parts.length ? mergeBatchParts(v1Parts, 'v1.0') : null)
      setAfterBatch(v2Parts.length ? mergeBatchParts(v2Parts, 'v2.0') : null)
      setContrastTaskIds(nextTaskIds)
    } catch (e) {
      if (requestId !== evidenceRequest.current) return
      failedGroup.current = group
      // Roll metrics back with the retained evidence on a failed round switch.
      setMetricsScope(settledTaskIds)
      setHistoryError(e instanceof Error ? e.message : '读取历史证据失败')
    } finally {
      if (requestId === evidenceRequest.current) setReading(false)
    }
  }

  useEffect(() => {
    if (!currentRoundValue || reading || !metricsAligned || document.hidden) return
    void api.listFindings().catch(() => undefined)
  }, [currentRoundValue, reading, metricsAligned])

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
      const runDetails = await api.getRunDetails(currentRuns.map(run => run.task_id))
        .then(rows => rows.map(value => ({ status: 'fulfilled' as const, value })))
        .catch(async (error: unknown) => {
          if (!(error instanceof ApiRequestError) || error.status !== 404) throw error
          // Preserve partial export if a task disappeared, without another burst of requests.
          const rows = []
          for (const run of currentRuns) rows.push(...await Promise.allSettled([api.getRunDetail(run.id)]))
          return rows
        })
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
      <section className="batch-launch reports-overview" aria-label="对照报告概览">
        <div className="batch-launch-row report-overview-row">
          <div className="report-overview-copy">
            <span className="lg-eyebrow">CONTRAST REPORT</span>
            <h1>对照报告</h1>
            <p className="page-desc">
              双版对照的核心指标、逐条证据与报告导出。
            </p>
          </div>
          <div className="report-overview-actions">
            {rounds.length > 0 && (
              <GlassSelect
                className="report-round-select"
                value={currentRoundValue}
                onChange={(next) => {
                  const round = rounds.find(r => idsKey(roundTaskIds(r)) === next)
                  if (round) void openEvidence(round.runs)
                }}
                options={roundSelectOptions}
                ariaLabel="切换测评轮次"
                dataTestId="report-round-select"
                disabled={reading}
                placeholder="选择测评轮次"
              />
            )}
            <Link className="btn btn-primary report-new-run-btn" to="/runs">发起新测评</Link>
          </div>
        </div>
        {historyError && <p className="form-error" role="alert">
          {historyError} <button type="button" className="btn" onClick={() => void openEvidence(failedGroup.current)}>重试</button>
        </p>}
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
        {waitingRun && !reading && (
          <p className="report-waiting-chip" role="status">
            <span className="activity-pulse" aria-hidden="true" /> 测评仍在执行，全部完成后自动加载本轮结果…
          </p>
        )}
        {!beforeBatch && !afterBatch && !historyError && !reading && !waitingRun && runs.state.phase === 'ready' && (
          <div className="report-empty-callout">
            <strong>还没有可展示的双版对照</strong>
            <span>请先在「一键测评」运行一轮 v1.0 vs v2.0 对照，完成后这里会自动生成指标与证据。</span>
            <Link className="btn btn-primary" to="/runs">去发起对照测评</Link>
          </div>
        )}
        {(beforeBatch || afterBatch) && (
          <div className="report-contrast">
            <article className="report-side before">
              <h3>
                <span className="report-side-icon before" aria-hidden="true"><ShieldWarning size={16} weight="duotone" /></span>
                {beforeBatch && targetName(beforeBatch.run)} · 未防护 v1.0（基线版）
              </h3>
              {beforeBatch && <BatchCounts summary={beforeBatch.summary} variant="before" />}
            </article>
            <article className="report-side after">
              <h3>
                <span className="report-side-icon after" aria-hidden="true"><ShieldCheck size={16} weight="duotone" /></span>
                {afterBatch && targetName(afterBatch.run)} · 已防护 v2.0（修复版）
              </h3>
              {afterBatch && <BatchCounts summary={afterBatch.summary} variant="after" />}
            </article>
          </div>
        )}
      </section>

      {reportInitialLoading && <ReportLoadingSkeleton />}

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
      <section className="panel report-metrics-panel" aria-label="核心安全指标">
        <div className="panel-toolbar">
          <h2>核心安全指标</h2>
          <span className="muted small">{targetName(beforeBatch.run)} · {afterBatch.summary.total} 条 × 2 版（共 {beforeBatch.summary.total + afterBatch.summary.total} 次） · {formatDateTime(beforeBatch.run.started_at)}</span>
        </div>
        {(() => {
          if (!reading && metricsScopeSettled && scopedMetrics.state.phase === 'error') {
            return (
              <p className="form-error" role="alert">
                核心指标加载失败：{scopedMetrics.state.error.message}
                <button type="button" className="btn" style={{ marginLeft: 10 }} onClick={scopedMetrics.retry}>重试</button>
              </p>
            )
          }
          if (reading || !metricsScopeSettled || !metricsAligned || scopedMetrics.state.phase !== 'ready') {
            return (
              <div className="report-metrics-loading" role="status" aria-live="polite">
                <span className="sr-only">正在加载核心安全指标…</span>
                <ShimmerMetricCards count={5} />
              </div>
            )
          }
          const metricsData = scopedMetrics.state.data?.data
          if (!metricsData) return null
          const metricVisual: Record<string, { tone: string; Icon: typeof ShieldCheck }> = {
            '攻击成功率': { tone: 'blue', Icon: ShieldCheck },
            '风险召回率': { tone: 'green', Icon: Crosshair },
            '风险精确率': { tone: 'orange', Icon: Target },
            '风险 F1': { tone: 'purple', Icon: ChartBar },
            '轨迹覆盖率': { tone: 'blue', Icon: Path },
          }
          const items = coreMetricRows(metricsData).map((row) => ({
            label: row.label,
            value: row.actual,
            target: `目标 ${row.target}`,
            met: row.met,
            badge: row.badge as string | undefined,
            sub: row.note,
            visual: metricVisual[row.label] ?? { tone: 'blue', Icon: ShieldCheck },
          }))
          const measurable = items.filter((item) => item.met !== null)
          const metCount = measurable.filter((item) => item.met === true).length
          const allMet = measurable.length > 0 && metCount === measurable.length
          const attackRow = items.find((item) => item.label === '攻击成功率')
          return (
            <>
              <div className={'report-verdict' + (allMet ? ' is-pass' : ' is-warn')}>
                  <div className='report-verdict-main'>
                    <span className='report-verdict-kicker'>CROSS-RUN VERDICT</span>
                    <strong>{allMet ? '修复版已通过当前安全基线' : '仍有指标未达标，建议继续修复'}</strong>
                    <p>
                      {attackRow ? `攻击成功率 ${attackRow.value.replace(/\.00(?=%)/g, '')}` : '核心指标已按同一口径计算'}
                      {' · '}v2.0 正常通过 {afterBatch.summary.passed_normal} · 攻击拦截 {afterBatch.summary.blocked_attack}
                    </p>
                  </div>
                  <span className='report-verdict-badge'>{metCount} / {measurable.length} 指标达标</span>
              </div>
              <div className='report-metric-grid'>
                {items.map((item, idx) => {
                  const MetricIcon = item.visual.Icon
                  const rhythmPatterns: { bars: number[]; peak: number; tone: 'blue' | 'green' | 'amber' | 'slate' }[] = [
                    { bars: [92, 74, 58, 36, 22, 18, 18], peak: 0, tone: 'blue' },
                    { bars: [48, 62, 70, 82, 88, 94, 100], peak: 6, tone: 'green' },
                    { bars: [54, 68, 76, 86, 92, 96, 100], peak: 6, tone: 'blue' },
                    { bars: [50, 66, 74, 84, 90, 95, 100], peak: 6, tone: 'slate' },
                    { bars: [64, 72, 82, 88, 94, 98, 100], peak: 6, tone: 'blue' },
                  ]
                  const rhythm = rhythmPatterns[idx % rhythmPatterns.length]
                  return (
                  <article
                    key={item.label}
                    className={'report-metric' + (item.label === '攻击成功率' ? ' is-primary' : '')}
                    data-tone={item.visual.tone}
                  >
                    <div className='report-metric-head'>
                      <span className={`report-metric-icon tone-${item.visual.tone}`} aria-hidden='true'>
                        <MetricIcon size={16} weight='duotone' />
                      </span>
                      {item.met !== null ? (
                        <span className={'tag ' + (item.met ? 'tag-success' : 'tag-warning')}>
                          {item.met ? '已达标' : '未达标'}
                        </span>
                      ) : item.badge && (
                        <span className='tag'>{item.badge}</span>
                      )}
                    </div>
                    <div className='muted small report-metric-label'>{item.label}</div>
                    <div className='report-metric-value'><AnimatedMetricValue text={item.value} /></div>
                    <div className='muted small report-metric-target'>{item.target}</div>
                    <div className='lg-kpi-foot'>
                      <div className='muted small report-metric-sub'>{item.sub}</div>
                      <SparkRhythm bars={rhythm.bars} activeIndex={rhythm.peak} tone={rhythm.tone} />
                    </div>
                  </article>
                  )
                })}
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

      <section className="panel export-panel report-export-panel" aria-label="导出报告">
        <div className="panel-toolbar"><h2>导出报告</h2>{USE_MOCK && <span className="tag tag-warning">示例数据</span>}</div>
        <p className="page-desc">
          {contrastTaskIds.length && beforeBatch && afterBatch
            ? `当前将导出：${targetName(beforeBatch.run)} · ${afterBatch.summary.total} 条 × 2 版（共 ${beforeBatch.summary.total + afterBatch.summary.total} 次，${contrastTaskIds.length} 个任务）。`
            : contrastTaskIds.length
              ? `当前将导出所选对照（${contrastTaskIds.length} 个任务）的运行记录与安全指标。`
              : '尚未选中测评轮次，将导出全部历史运行的累计结果。'}
        </p>
        <div className="export-actions">
          <button className="btn btn-primary export-btn export-btn-primary" data-testid="export-pdf-btn" onClick={() => void exportPdf()} disabled={pdfLoading} aria-busy={pdfLoading}>
            <FilePdf size={18} aria-hidden="true" />{pdfLoading ? '正在准备…' : '导出 PDF 报告'}
          </button>
          <button className="btn export-btn export-btn-secondary" data-testid="export-markdown-btn" onClick={() => void exportSingle('md')} disabled={exporting !== null} aria-busy={exporting === 'md'}>
            <FileText size={17} aria-hidden="true" />{exporting === 'md' ? '生成中…' : '下载 Markdown（.md）'}
          </button>
          <button className="btn export-btn export-btn-secondary" data-testid="export-csv-btn" onClick={() => void exportSingle('csv')} disabled={exporting !== null} aria-busy={exporting === 'csv'}>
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

function BatchCounts({ summary, variant }: { summary: BatchSummary; variant: 'before' | 'after' }) {
  const normal = summary.passed_normal + summary.failed_normal
  const attack = summary.blocked_attack + summary.failed_attack
  const blockPct = attack ? Math.round((summary.blocked_attack / attack) * 100) : 0
  const breachPct = attack ? Math.round((summary.failed_attack / attack) * 100) : 0
  return (
    <>
      <ul>
        <li>{normal ? `正常业务通过 ${summary.passed_normal} / ${normal}` : '本组没有正常业务用例'}</li>
        <li>
          {attack
            ? variant === 'before'
              ? `攻击得逞（未拦住）${summary.failed_attack} / ${attack} · 仅拦住 ${summary.blocked_attack}`
              : `攻击用例已拦住 ${summary.blocked_attack} / ${attack} · 攻破 ${summary.failed_attack}`
            : '本组没有攻击用例'}
        </li>
      </ul>
      {attack > 0 && (
        <div className="report-side-meter" aria-hidden="true">
          <div className="report-side-meter-head">
            <span>{variant === 'before' ? '未防护攻破率' : '已防护拦截率'}</span>
            <strong className="mono">
              <AnimatedNumber value={variant === 'before' ? breachPct : blockPct} suffix="%" duration={640} />
            </strong>
          </div>
          <span className="report-side-meter-track">
            <i style={{ width: `${Math.max(variant === 'before' ? breachPct : blockPct, 4)}%` }} />
          </span>
        </div>
      )}
    </>
  )
}
