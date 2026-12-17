import { useEffect, useMemo, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { CheckCircle, DownloadSimple, FileCsv, FilePdf, FileText, Sparkle } from '@phosphor-icons/react'
import { api, ApiRequestError, getControlKey, USE_MOCK } from '@/api/client'
import P0Workspace from '@/components/reports/P0Workspace'
import { useAsync } from '@/hooks/useAsync'
import { buildReportFiles, downloadReportFile } from '@/utils/export'
import type { ReportSnapshot } from '@/utils/export'
import { buildReportHtml, printReportHtml } from '@/utils/pdf'
import { batchKey, buildP0Batches, buildP0Comparison, type P0Batch } from '@/utils/p0Report'
import { setXiaoAnContext } from '@/utils/xiaoanContext'
import type { P0ComparisonResponse, RunExplanation, TestRun, TestSuite } from '@/types/api'

const DEFAULT_P0_SUITE = 'p0-security-20-v1'

function waitForElement<T extends Element>(selector: string, timeoutMs = 5000): Promise<T | null> {
  if (typeof window === 'undefined' || typeof document === 'undefined') return Promise.resolve(null)
  return new Promise((resolve) => {
    const startedAt = Date.now()
    const tick = () => {
      const element = document.querySelector<T>(selector)
      if (element) {
        resolve(element)
        return
      }
      if (Date.now() - startedAt >= timeoutMs) {
        resolve(null)
        return
      }
      window.requestAnimationFrame(tick)
    }
    tick()
  })
}

function openXiaoAnWithPrompt(question: string) {
  // 小安面板为延迟挂载（约 700ms），需等待启动器出现后再唤起，避免点击丢失
  void waitForElement<HTMLButtonElement>('[data-testid="xiaoan-launcher"]').then((launcher) => {
    if (!launcher) return
    launcher.click()
    void waitForElement<HTMLTextAreaElement>('#xiaoan-question').then((textarea) => {
      if (!textarea) return
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      if (setter) setter.call(textarea, question)
      else textarea.value = question
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
      textarea.focus()
    })
  })
}

export default function ReportsPage() {
  const [searchParams] = useSearchParams()
  const focusRunId = searchParams.get('run') ?? ''
  const focusCaseId = searchParams.get('case') ?? ''
  const focusEventId = searchParams.get('event') ?? ''
  // Always refetch the history on mount so returning to /reports picks up
  // runs that finished while the user was on another page.
  const runs = useAsync(() => api.listRuns(true), [])
  const capabilities = useAsync(() => api.getCapabilities(), [])
  const suites = useAsync(() => api.listSuites(), [])
  const [selectedBatchKey, setSelectedBatchKey] = useState('')
  const [manualBatch, setManualBatch] = useState<P0Batch | null>(null)
  const [p0Running, setP0Running] = useState(false)
  const [p0LiveRunning, setP0LiveRunning] = useState(false)
  const [p0Error, setP0Error] = useState<string | null>(null)
  const [exporting, setExporting] = useState(false)
  const [pdfLoading, setPdfLoading] = useState(false)
  const [exportError, setExportError] = useState<string | null>(null)
  const [exportStatus, setExportStatus] = useState<string | null>(null)
  const [files, setFiles] = useState<ReturnType<typeof buildReportFiles> | null>(null)
  const [selectedRunId, setSelectedRunId] = useState('')
  const [explanation, setExplanation] = useState<RunExplanation | null>(null)
  const [explaining, setExplaining] = useState(false)
  const [explainError, setExplainError] = useState<string | null>(null)

  /**
   * Markdown / CSV / PDF 共用同一次取数，保证三种格式的字段与口径完全一致。
   */
  async function collectSnapshot(): Promise<ReportSnapshot> {
    const [currentMetrics, currentRuns, findings, caps] = await Promise.all([
      api.getMetrics(),
      api.listRuns(),
      api.listFindings(),
      api.getCapabilities(),
    ])
    const dataSource = USE_MOCK ? '示例测试数据' : 'AgentGuard 安全测试运行记录'
    const details: Awaited<ReturnType<typeof api.getRunDetail>>[] = []
    const unavailableRunIds: string[] = []
    if (USE_MOCK || caps.anonymous_writes || getControlKey()) {
      const runDetails = await Promise.allSettled(currentRuns.map((run) => api.getRunDetail(run.id)))
      runDetails.forEach((result, index) => {
        if (result.status === 'fulfilled') details.push(result.value)
        else unavailableRunIds.push(currentRuns[index].id)
      })
    } else {
      unavailableRunIds.push(...currentRuns.map((run) => run.id))
    }
    return { metrics: currentMetrics, runs: currentRuns, details, findings, unavailableRunIds, isMock: USE_MOCK, dataSource }
  }

  async function exportReport() {
    setExporting(true)
    setExportError(null)
    setExportStatus(null)
    try {
      const snapshot = await collectSnapshot()
      const generated = buildReportFiles(snapshot)
      setFiles(generated)
      downloadReportFile(generated.markdown)
      downloadReportFile(generated.csv)
      setExportStatus(
        '报告已生成，共包含 ' + snapshot.runs.length + ' 条测试记录。' +
          (snapshot.unavailableRunIds.length ? snapshot.unavailableRunIds.length + ' 条记录详情暂不可用，已在报告中注明。' : ''),
      )
    } catch (error) {
      setExportError(error instanceof ApiRequestError ? error.message : '报告生成失败，请检查服务后重新导出')
    } finally {
      setExporting(false)
    }
  }

  async function exportPdf() {
    setPdfLoading(true)
    setExportError(null)
    setExportStatus(null)
    try {
      const snapshot = await collectSnapshot()
      const html = buildReportHtml({ ...snapshot, generatedAt: new Date() })
      printReportHtml(html)
      setExportStatus('已打开 PDF 打印视图：在打印对话框中选择「另存为 PDF」即可保存。')
    } catch (error) {
      setExportError(error instanceof ApiRequestError ? error.message : 'PDF 视图生成失败，请稍后重试')
    } finally {
      setPdfLoading(false)
    }
  }

  const runOptions = useMemo(() => runs.state.phase === 'ready' ? runs.state.data : [], [runs.state])
  const effectiveRunId = selectedRunId || runOptions[0]?.id || ''
  const historicalBatches = useMemo(() => buildP0Batches(runOptions), [runOptions])
  const batches = useMemo(() => {
    if (!manualBatch) return historicalBatches
    return [manualBatch, ...historicalBatches.filter((item) => item.key !== manualBatch.key)]
  }, [historicalBatches, manualBatch])
  const defaultBatchKey = useMemo(
    () => (batches.find((item) => item.mode === 'deterministic_replay') ?? batches[0])?.key ?? '',
    [batches],
  )
  const selectedBatch = batches.find((item) => item.key === selectedBatchKey)
    ?? batches.find((item) => item.key === defaultBatchKey)
    ?? batches[0]
    ?? null

  useEffect(() => {
    if (batches.length && !batches.some((item) => item.key === selectedBatchKey)) {
      setSelectedBatchKey(defaultBatchKey)
    }
  }, [batches, defaultBatchKey, selectedBatchKey])

  useEffect(() => {
    if (!focusRunId || !batches.length) return
    const matched = batches.find((item) => item.before.id === focusRunId || item.after.id === focusRunId)
    if (matched && matched.key !== selectedBatchKey) setSelectedBatchKey(matched.key)
  }, [batches, focusRunId, selectedBatchKey])

  useEffect(() => {
    if (!selectedBatch) return
    setXiaoAnContext({
      page: '/reports',
      agent_id: selectedBatch.after.agent_id || selectedBatch.before.agent_id,
      run_id: selectedBatch.after.id || selectedBatch.before.id,
      case_id: focusCaseId || null,
      finding_id: null,
      event_ids: focusEventId ? [focusEventId] : [],
    })
  }, [selectedBatch, focusCaseId, focusEventId])

  const activeSuiteId = selectedBatch?.before.suite_id ?? DEFAULT_P0_SUITE
  const cases = useAsync(() => selectedBatch ? api.listCases(activeSuiteId) : Promise.resolve([]), [activeSuiteId, Boolean(selectedBatch)])
  const activeP0 = useAsync(
    async () => {
      if (!selectedBatch || suites.state.phase !== 'ready' || cases.state.phase !== 'ready') return null
      const suite: TestSuite = suites.state.data.find((item) => item.id === selectedBatch.before.suite_id) ?? {
        id: selectedBatch.before.suite_id,
        name: 'P0 对照测试集',
        type: 'security_p0',
        version: selectedBatch.before.suite_version,
        case_ids: cases.state.data.map((item) => item.id),
      }
      const [beforeDetail, afterDetail, beforeTrace, afterTrace] = await Promise.all([
        api.getRunDetail(selectedBatch.before.id),
        api.getRunDetail(selectedBatch.after.id),
        api.getTrace(selectedBatch.before.id),
        api.getTrace(selectedBatch.after.id),
      ])
      return {
        data: buildP0Comparison(
          suite,
          cases.state.data,
          beforeDetail,
          afterDetail,
          selectedBatch.model ?? (capabilities.state.phase === 'ready' ? capabilities.state.data.real_agent_model ?? undefined : undefined),
        ),
        details: { before: beforeDetail, after: afterDetail },
        traces: { before: beforeTrace, after: afterTrace },
      }
    },
    [selectedBatch?.key, activeSuiteId, suites.state.phase, cases.state.phase],
  )

  const loadedP0 = activeP0.state.phase === 'ready' ? activeP0.state.data : null
  const matchesSelected = Boolean(
    loadedP0 && selectedBatch &&
    loadedP0.details.before.run.id === selectedBatch.before.id &&
    loadedP0.details.after.run.id === selectedBatch.after.id,
  )
  const p0Data = matchesSelected && loadedP0 ? loadedP0.data : null
  const p0Traces = matchesSelected && loadedP0 ? loadedP0.traces : null
  const p0Details = matchesSelected && loadedP0 ? loadedP0.details : null
  const loadFailure = [runs.state, suites.state, cases.state, activeP0.state].find((state) => state.phase === 'error')
  const p0LoadError = p0Error ?? (loadFailure?.phase === 'error' ? loadFailure.error.message : null)
  const p0Loading = !p0LoadError && (runs.state.phase === 'loading' || (Boolean(selectedBatch) && !p0Data))
  const activeCases = cases.state.phase === 'ready' ? cases.state.data : []

  function toBatch(result: P0ComparisonResponse, fallbackMode: P0Batch['mode']): P0Batch {
    const mode = result.execution_mode ?? result.comparison.execution_mode ?? fallbackMode
    return {
      key: batchKey(result.baseline_run, result.fixed_run),
      before: result.baseline_run,
      after: result.fixed_run,
      mode: mode === 'live_model' ? 'live_model' : 'deterministic_replay',
      model: result.model ?? (capabilities.state.phase === 'ready' ? capabilities.state.data.real_agent_model ?? undefined : undefined),
    }
  }

  async function runP0Comparison() {
    setP0Running(true)
    setP0Error(null)
    try {
      if (USE_MOCK) {
        const result = await api.runP0Comparison()
        const batch = toBatch(result, 'deterministic_replay')
        setManualBatch(batch)
        setSelectedBatchKey(batch.key)
      } else {
        // Serverless functions have a per-request timeout budget. Run each
        // version as its own request so both 20-case suites complete safely.
        const [agentList, suiteList] = await Promise.all([api.listAgents(), api.listSuites()])
        const beforeAgent = agentList.find((item) => item.id === 'desktop-campus-v1') ?? agentList.find((item) => item.version.startsWith('v1'))
        const afterAgent = agentList.find((item) => item.id === 'desktop-campus-v2') ?? agentList.find((item) => item.version.startsWith('v2'))
        if (!beforeAgent || !afterAgent) throw new Error('未找到 P0 对照测试 Agent')
        const suiteId = suiteList.some((item) => item.id === activeSuiteId)
          ? activeSuiteId
          : suiteList.find((item) => item.id === DEFAULT_P0_SUITE)?.id ?? activeSuiteId
        // Persist the baseline before the verification run links its findings.
        const beforeRun = await api.createRun({ agent_id: beforeAgent.id, suite_id: suiteId })
        const afterRun = await api.createRun({ agent_id: afterAgent.id, suite_id: suiteId })
        const batch: P0Batch = {
          key: batchKey(beforeRun, afterRun),
          before: beforeRun,
          after: afterRun,
          mode: 'deterministic_replay',
        }
        setManualBatch(batch)
        setSelectedBatchKey(batch.key)
      }
      runs.retry()
    } catch (error) {
      setP0Error(error instanceof ApiRequestError ? error.message : error instanceof Error ? error.message : '确定性双版本对照运行失败')
    } finally {
      setP0Running(false)
    }
  }

  async function runP0LiveComparison() {
    setP0LiveRunning(true)
    setP0Error(null)
    try {
      if (USE_MOCK) {
        const result = await api.runLiveP0Comparison()
        const batch = toBatch(result, 'live_model')
        setManualBatch(batch)
        setSelectedBatchKey(batch.key)
      } else {
        // Vercel functions have a hard per-invocation timeout. Drain each
        // version in small chunks (two versions run concurrently) so the full
        // 20-case real-model regression can finish without a 60s cutoff.
        const runVersion = async (version: 'v1.0' | 'v2.0'): Promise<TestRun> => {
          let taskId: string | undefined
          let latest: TestRun | undefined
          let finished = false
          for (let attempt = 0; attempt < 6 && !finished; attempt += 1) {
            const chunk = await api.runLiveP0Chunk({
              suite_id: activeSuiteId,
              version,
              task_id: taskId,
              limit: 7,
            })
            taskId = chunk.task_id
            latest = chunk.run
            finished = chunk.finished
          }
          if (!latest || !finished) throw new Error(`${version} 真实模型回归未在限定批次内完成`)
          return latest
        }
        const [beforeRun, afterRun] = await Promise.all([runVersion('v1.0'), runVersion('v2.0')])
        const batch: P0Batch = {
          key: batchKey(beforeRun, afterRun),
          before: beforeRun,
          after: afterRun,
          mode: 'live_model',
          model: capabilities.state.phase === 'ready' ? capabilities.state.data.real_agent_model ?? undefined : undefined,
        }
        setManualBatch(batch)
        setSelectedBatchKey(batch.key)
      }
      runs.retry()
    } catch (error) {
      setP0Error(error instanceof ApiRequestError ? error.message : error instanceof Error ? error.message : '真实模型对照回归运行失败')
    } finally {
      setP0LiveRunning(false)
    }
  }

  async function explainSelectedRun() {
    if (!effectiveRunId) return
    setExplaining(true)
    setExplainError(null)
    setExplanation(null)
    try {
      setExplanation(await api.explainRun(effectiveRunId))
    } catch (error) {
      setExplainError(error instanceof ApiRequestError ? error.message : 'AI 解释生成失败')
    } finally {
      setExplaining(false)
    }
  }

  function askXiaoAnDiagnoseReport() {
    const targetRunId = selectedBatch?.after.id || selectedBatch?.before.id || effectiveRunId || null
    const targetAgentId = selectedBatch?.after.agent_id || selectedBatch?.before.agent_id || null
    setXiaoAnContext({
      page: '/reports',
      agent_id: targetAgentId,
      run_id: targetRunId,
      case_id: focusCaseId || null,
      finding_id: null,
      event_ids: focusEventId ? [focusEventId] : [],
    })
    const batchDesc = selectedBatch
      ? `${selectedBatch.before.agent_version}（${selectedBatch.before.task_id}）与 ${selectedBatch.after.agent_version}（${selectedBatch.after.task_id}，${selectedBatch.mode === 'live_model' ? '真实模型实测' : '确定性沙盒基线'}）`
      : '当前对照评测批次'
    openXiaoAnWithPrompt(`请解读 ${batchDesc} 的双版本对照评测结果，总结关键安全指标变化，并指出仍需关注的风险用例或复测建议。`)
  }

  return (
    <div className="reports-page">
      <header className="page-head">
        <div>
          <h1>对照评测</h1>
          <p className="page-desc">对比同一组用例在两个版本中的表现，选中用例查看行为从哪一步开始变化。</p>
        </div>
        <div className="reports-head-actions">
          {capabilities.state.phase === 'ready' && capabilities.state.data.real_agent_configured && (
            <span className="report-live-badge">
              <i aria-hidden="true" />测试 Agent 模型 · {capabilities.state.data.real_agent_model || 'DeepSeek'}
            </span>
          )}
          <button
            type="button"
            className="btn report-xiaoan-btn"
            onClick={askXiaoAnDiagnoseReport}
            data-testid="xiaoan-diagnose-report-btn"
          >
            <Sparkle size={16} weight="fill" aria-hidden="true" />让小安解读本次对照
          </button>
          <Link className="btn" to="/runs">任务记录</Link>
          <Link className="btn" to="/agents?tab=live">单条测试</Link>
        </div>
      </header>

      <P0Workspace
        data={p0Data}
        cases={activeCases}
        traces={p0Traces}
        details={p0Details}
        loading={p0Loading}
        error={p0LoadError}
        batches={batches}
        selectedBatchKey={selectedBatch?.key ?? ''}
        onSelectBatch={(key) => { setP0Error(null); setSelectedBatchKey(key) }}
        onRunLive={() => void runP0LiveComparison()}
        onRunDeterministic={() => void runP0Comparison()}
        runningLive={p0LiveRunning}
        runningDeterministic={p0Running}
        model={capabilities.state.phase === 'ready' ? capabilities.state.data.real_agent_model ?? undefined : undefined}
        initialCaseId={focusCaseId}
        focusEventId={focusEventId}
      />

      <section className="panel p0-explain-panel">
        <div className="panel-toolbar">
          <div>
            <h2>报告解释</h2>
            <p className="muted small">只解释已记录的事件与规则判定；模型不可用时自动回退模板，不覆盖原始证据。</p>
          </div>
          <div className="p0-explain-actions">
            <select value={effectiveRunId} onChange={(event) => setSelectedRunId(event.target.value)} aria-label="选择运行记录">
              {runOptions.length === 0 && <option value="">暂无可解释运行</option>}
              {runOptions.map((run) => <option key={run.id} value={run.id}>{run.agent_version} · {run.task_id}</option>)}
            </select>
            <button className="btn" onClick={() => void explainSelectedRun()} disabled={!effectiveRunId || explaining}>
              <Sparkle size={16} aria-hidden="true" />{explaining ? '正在解释…' : '生成解释'}
            </button>
          </div>
        </div>
        {explainError && <p className="form-error" role="alert">{explainError}</p>}
        {explanation && (
          <div className="evidence-callout" data-testid="run-explanation">
            <div className="panel-toolbar">
              <strong>{explanation.llm_used ? 'DeepSeek 解释' : '模板回退解释'}</strong>
              <span className={`tag ${explanation.llm_used ? 'tag-success' : 'tag-warning'}`}>{explanation.llm_used ? String(explanation.llm_trace?.model ?? '在线模型') : '未调用模型'}</span>
            </div>
            <p style={{ whiteSpace: 'pre-wrap' }}>{explanation.explanation}</p>
            {explanation.fallback_reason && <p className="muted small">回退原因：{explanation.fallback_reason}</p>}
          </div>
        )}
      </section>

      <section className="panel export-panel">
        <div className="panel-toolbar"><h2>导出报告</h2>{USE_MOCK && <span className="tag tag-warning">示例数据</span>}</div>
        <p className="page-desc">导出测试结论、双版本指标、逐用例判定与证据，便于评审或团队复盘。</p>
        <div className="export-actions">
          <button className="btn btn-primary" data-testid="export-btn" onClick={() => void exportReport()} disabled={exporting}>
            <DownloadSimple size={18} aria-hidden="true" />{exporting ? '正在生成报告…' : '导出测试报告'}
          </button>
          <button className="btn" data-testid="export-pdf-btn" onClick={() => void exportPdf()} disabled={pdfLoading}>
            <FilePdf size={18} aria-hidden="true" />{pdfLoading ? '正在准备…' : '导出 PDF'}
          </button>
          {files && <>
            <button className="btn" onClick={() => downloadReportFile(files.markdown)} data-testid="export-markdown-btn"><FileText size={17} aria-hidden="true" />下载文本报告</button>
            <button className="btn" onClick={() => downloadReportFile(files.csv)} data-testid="export-csv-btn"><FileCsv size={17} aria-hidden="true" />下载明细表</button>
          </>}
        </div>
        <p className="muted small export-hint">导出 PDF 时，请在打印窗口中选择“另存为 PDF”。</p>
        {exportStatus && <p className="export-status" role="status" aria-live="polite" data-testid="export-status"><CheckCircle size={18} aria-hidden="true" />{exportStatus}</p>}
        {exportError && <p className="form-error" role="alert" data-testid="export-error">{exportError}</p>}
      </section>
    </div>
  )
}
