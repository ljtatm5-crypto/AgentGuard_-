import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowClockwise, ArrowRight, ArrowUpRight, CaretLeft, CaretRight, CircleNotch, ClockCountdown, Cpu, Crosshair, FunnelSimple, GitDiff, MagnifyingGlass, Play, ShieldCheck, ShieldWarning, Stack, Trash, WarningCircle, X } from '@phosphor-icons/react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { api, ApiRequestError, USE_MOCK } from '@/api/client'
import { AsyncBoundary } from '@/components/AsyncBoundary'
import { GlassSelect } from '@/components/GlassSelect'
import { JudgeSourceTag, PolicyTag, StatusTag } from '@/components/Tags'
import { useAsync } from '@/hooks/useAsync'
import { useActivityIndicator } from '@/contexts/AppActivity'
import { FixAdvice, RunReview } from '@/components/RunVerdictExtras'
import { RISK_TAG_LABELS, TRACE_TYPE_LABELS, TRACE_TYPE_ORDER } from '@/types/enums'
import { humanRunLabel, plainForCaseId } from '@/utils/campusCases'
import { buildTraceView } from '@/utils/trace'
import { setXiaoAnContext } from '@/utils/xiaoanContext'
import { formatClock, formatDateTime } from '@/utils/time'
import { buildRounds, defenseBadgeFor, reportUrlFor, roundCaseLabel, runTarget, runTargetName } from '@/utils/runRounds'
import type { TraceEventType } from '@/types/enums'
import type { Agent, JudgeResult, TestRun, TraceEvent, WorkbenchBatchResult } from '@/types/api'

/**
 * 单次渲染的轨迹事件条数。
 * 大批量事件（500+）一次性挂载会阻塞主线程，先渲染首屏，其余按需追加。
 */
const TRACE_PAGE_SIZE = 60
const RUNS_PAGE_SIZE = 5

function paginationItems(currentPage: number, totalPages: number): Array<number | 'ellipsis'> {
  if (totalPages <= 7) return Array.from({ length: totalPages }, (_, index) => index + 1)

  const items: Array<number | 'ellipsis'> = [1]
  const start = Math.max(2, currentPage - 1)
  const end = Math.min(totalPages - 1, currentPage + 1)
  if (start > 2) items.push('ellipsis')
  for (let page = start; page <= end; page += 1) items.push(page)
  if (end < totalPages - 1) items.push('ellipsis')
  items.push(totalPages)
  return items
}

export default function RunsPage() {
  const runsRefreshRef = useRef(false)
  const runs = useAsync(() => {
    const fresh = runsRefreshRef.current
    runsRefreshRef.current = false
    return api.listRuns({ fresh })
  }, [])
  const suites = useAsync(() => api.listSuites(), [])
  const capabilities = useAsync(() => api.getCapabilities(), [])
  const { runId } = useParams()
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const opened = runId ?? searchParams.get('run')
  const focusedCase = searchParams.get('case') ?? ''
  const focusedEvents = searchParams.get('events') ?? ''
  const eventIds = focusedEvents.split(',').filter(Boolean)
  const traceSection = useRef<HTMLElement>(null)
  const [batchTarget, setBatchTarget] = useState<'campus' | 'deepseek' | 'dify' | 'fastgpt'>('campus')
  const [agents, setAgents] = useState<Agent[]>([])
  const [batchVersion, setBatchVersion] = useState<'contrast' | 'v1.0' | 'v2.0'>('contrast')
  const [selectedSuiteId, setSelectedSuiteId] = useState('all')
  const [asyncMode, setAsyncMode] = useState(false)
  const [batchScope, setBatchScope] = useState('')
  const [batching, setBatching] = useState(false)
  const [batchError, setBatchError] = useState<string | null>(null)
  const [batchResult, setBatchResult] = useState<WorkbenchBatchResult | null>(null)
  const [contrastLink, setContrastLink] = useState<string>('')
  const [selectedCaseId, setSelectedCaseId] = useState('')
  const [selectedEventId, setSelectedEventId] = useState('')
  const [resultFilter, setResultFilter] = useState<'all' | 'failed' | 'review'>('all')
  const [traceTypes, setTraceTypes] = useState<TraceEventType[]>([])
  const [traceQuery, setTraceQuery] = useState('')
  const [traceOnlyIssues, setTraceOnlyIssues] = useState(false)
  const [traceLimit, setTraceLimit] = useState(TRACE_PAGE_SIZE)
  const [runsPage, setRunsPage] = useState(1)
  const [deletingKey, setDeletingKey] = useState<string | null>(null)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [scrollTick, setScrollTick] = useState(0)
  const [pollTimeout, setPollTimeout] = useState(false)
  const { retry: retryRuns } = runs
  const history = runs.state.phase === 'ready' ? runs.state.data : []
  const polling = batching || history.some((r) => r.status === 'pending' || r.status === 'running')
  useEffect(() => {
    if (USE_MOCK) { setAgents([]); return }
    let active = true
    void api.listAgents().then((rows) => { if (active) setAgents(rows) }).catch(() => { if (active) setAgents([]) })
    return () => { active = false }
  }, [])
  useEffect(() => {
    if (opened || polling || runs.state.phase !== 'ready' || document.hidden) return
    const latest = buildRounds(runs.state.data).find(round => round.paired && !round.active)
    if (!latest) return
    const ids = latest.runs.map(run => run.task_id)
    void api.getEvidenceBatch(ids).catch(() => undefined)
    void api.getMetrics(ids).catch(() => undefined)
  }, [opened, polling, runs.state])
  const activeRuns = history.filter((r) => r.status === 'pending' || r.status === 'running')
  const activeRunTotal = activeRuns.reduce((sum, r) => sum + (r.total || 0), 0)
  const activeRunDone = activeRuns.reduce((sum, r) => sum + (r.completed || 0), 0)
  useActivityIndicator(
    'runs',
    batching || polling,
    batching ? '正在发起对照测评' : '正在执行安全测评',
    activeRunTotal > 0 ? activeRunDone / activeRunTotal : null,
  )
  useEffect(() => {
    if (!polling) { setPollTimeout(false); return }
    if (pollTimeout) return
    const startedAt = Date.now()
    const timer = window.setInterval(() => {
      if (Date.now() - startedAt > 600_000) {
        window.clearInterval(timer)
        setPollTimeout(true)
        return
      }
      if (!document.hidden) {
        runsRefreshRef.current = true
        retryRuns()
      }
    }, 3000)
    return () => window.clearInterval(timer)
  }, [polling, pollTimeout, retryRuns])
  const detail = useAsync(
    () => (opened ? api.getRunDetail(opened) : Promise.resolve(null)),
    [opened],
  )
  const trace = useAsync(
    () => (opened ? api.getTrace(opened) : Promise.resolve([])),
    [opened],
  )

  // 同一路由组件会在不同 runId 之间复用，必须清空上一轮筛选/选中/轨迹状态。
  useEffect(() => {
    setSelectedCaseId('')
    setSelectedEventId('')
    setResultFilter('all')
    setTraceTypes([])
    setTraceQuery('')
    setTraceOnlyIssues(false)
    setTraceLimit(TRACE_PAGE_SIZE)
  }, [opened])

  useEffect(() => {
    if (detail.state.phase !== 'ready' || !detail.state.data) return
    const results = detail.state.data.results
    const requestedCase = selectedCaseId || focusedCase
    const active = results.find((result) => result.case_id === requestedCase)
      ?? results.find((result) => result.status === 'failed')
      ?? results[0]
    if (!active) return
    setXiaoAnContext({
      page: '/runs', run_id: detail.state.data.run.id, case_id: active.case_id,
      finding_id: null, event_ids: active.evidence.event_ids,
    })
  }, [detail.state, selectedCaseId, focusedCase])

  useEffect(() => {
    if (trace.state.phase !== 'ready' || !opened || (!focusedCase && !focusedEvents)) return
    const frame = requestAnimationFrame(() => {
      const target = traceSection.current?.querySelector<HTMLElement>('[data-evidence-focus="true"]')
      if (!target) return
      target.scrollIntoView({
        behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
        block: 'center',
      })
      target.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(frame)
  }, [trace.state, opened, focusedCase, focusedEvents])

  // 工作区容器自带整屏最小高度，页面一开始就够高；绘制前一次性定位，只滚一次、不再补滚
  useLayoutEffect(() => {
    // 带证据定位参数时由定位逻辑负责滚动，避免互相抢位置
    if (!opened || focusedCase || focusedEvents) return
    const el = traceSection.current
    if (!el) return
    const top = el.getBoundingClientRect().top + window.scrollY - 16
    window.scrollTo({ top: Math.max(0, top), behavior: 'instant' })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opened, scrollTick])

  function openRun(targetId: string) {
    setScrollTick((n) => n + 1)
    navigate(`/runs/${targetId}`)
  }

  function closeRun() {
    if (runId) {
      navigate('/runs')
      return
    }
    setSearchParams({})
  }

  function refresh() {
    runsRefreshRef.current = true
    runs.retry()
    if (opened) {
      detail.retry()
      trace.retry()
    }
  }

  const availableSuites = useMemo(() => {
    if (suites.state.phase !== 'ready') return []
    return suites.state.data.filter((s) => !(s.type === 'mixed' && s.name.includes('P0')))
  }, [suites.state])

  const suiteNameOf = (id: string) => {
    const suite = suites.state.phase === 'ready' ? suites.state.data.find((s) => s.id === id) : undefined
    return suite?.name.replace(/（\d+条）\s*$/, '') || '测试集'
  }

  async function deleteRound(key: string, ids: string[]) {
    setDeletingKey(key)
    setDeleteError(null)
    try {
      for (const id of ids) await api.deleteRun(id)
      if (opened && ids.includes(opened)) closeRun()
    } catch (e) {
      setDeleteError(e instanceof ApiRequestError ? e.message : '删除失败，请稍后重试')
    } finally {
      setDeletingKey(null)
      runs.retry()
    }
  }

  const totalSuiteCount = availableSuites.reduce((sum, s) => sum + (s.case_ids?.length || 0), 0)
  const runAll = selectedSuiteId === 'all'
  const activeSuite = availableSuites.find((s) => s.id === selectedSuiteId)
  const suitesReady = suites.state.phase === 'ready'
  const activeSuiteCount = runAll ? totalSuiteCount : (activeSuite?.case_ids?.length ?? 0)
  const remoteTargets = new Set(
    agents
      .filter((agent) => agent.validate_status === 'validated' && (agent.adapter === 'dify' || agent.adapter === 'fastgpt'))
      .map((agent) => agent.adapter),
  )
  const targetOptions = [
    { value: 'campus', label: '校园沙盒 Agent' },
    { value: 'deepseek', label: 'DeepSeek 真实模型' },
    ...(remoteTargets.has('dify') ? [{ value: 'dify', label: 'Dify 自建靶场' }] : []),
    ...(remoteTargets.has('fastgpt') ? [{ value: 'fastgpt', label: 'FastGPT 自建靶场' }] : []),
  ]
  const versionOptions = [
    { value: 'contrast', label: '双版对照（v1.0 vs v2.0）' },
    { value: 'v2.0', label: '仅修复版 v2.0' },
    { value: 'v1.0', label: '仅基线版 v1.0' },
  ]
  const suiteOptions = [
    { value: 'all', label: `全部测试集${suitesReady && totalSuiteCount ? `（${totalSuiteCount} 条）` : ''}` },
    ...availableSuites.map((suite) => ({
      value: suite.id,
      label: `${suite.name.replace(/（\d+条）\s*$/, '')}（${suite.case_ids?.length || 0} 条）`,
    })),
  ]
  const asyncAvailable = !USE_MOCK
    && capabilities.state.phase === 'ready'
    && capabilities.state.data.async_tasks
    && capabilities.state.data.async_worker_configured === true

  function agentIdFor(target: typeof batchTarget, version: 'v1.0' | 'v2.0'): string | null {
    if (target === 'campus') return `desktop-campus-${version === 'v1.0' ? 'v1' : 'v2'}`
    if (target === 'deepseek') return `desktop-deepseek-${version === 'v1.0' ? 'v1' : 'v2'}`
    return agents.find((agent) => (
      agent.adapter === target
      && agent.version === version
      && agent.validate_status === 'validated'
    ))?.id ?? null
  }

  async function enqueueAsyncBatch() {
    const versions: Array<'v1.0' | 'v2.0'> = batchVersion === 'contrast' ? ['v1.0', 'v2.0'] : [batchVersion]
    const suitesToRun = runAll && availableSuites.length > 0
      ? availableSuites.map((suite) => suite.id)
      : [activeSuite?.id || 'desktop-security-v1']
    const plans = versions.map((version) => ({ version, agentId: agentIdFor(batchTarget, version) }))
    const missing = plans.find((plan) => !plan.agentId)
    if (missing) {
      const targetLabel = batchTarget === 'campus'
        ? '校园沙盒'
        : batchTarget === 'deepseek'
          ? '真实 DeepSeek'
          : batchTarget === 'dify' ? 'Dify 靶场' : 'FastGPT 靶场'
      throw new Error(`${targetLabel} ${missing.version} 尚未接入或未通过校验`)
    }
    const contrastId = batchVersion === 'contrast' ? crypto.randomUUID() : undefined
    const taskIds: string[] = []
    for (const suiteId of suitesToRun) {
      for (const plan of plans) {
        const run = await api.createRun({
          agent_id: plan.agentId as string,
          suite_id: suiteId,
          contrast_id: contrastId,
          async_mode: true,
        })
        taskIds.push(run.task_id)
      }
    }
    runsRefreshRef.current = true
    retryRuns()
    if (batchVersion === 'contrast') {
      navigate(`/reports?tasks=${encodeURIComponent(taskIds.join(','))}`)
    } else {
      navigate('/runs')
    }
  }

  async function runBatch() {
    setBatchError(null)
    setBatchResult(null)
    setContrastLink('')
    if ((batchTarget === 'dify' || batchTarget === 'fastgpt') && batchVersion === 'contrast') {
      const versions = new Set(agents.filter((agent) => agent.adapter === batchTarget && agent.validate_status === 'validated').map((agent) => agent.version))
      if (!versions.has('v1.0') || !versions.has('v2.0')) {
        setBatchError(`${batchTarget === 'dify' ? 'Dify' : 'FastGPT'} 双版对照需要同时接入 v1.0 与 v2.0 两个已校验应用，请先到「对话演示 → 接入靶场」完成连接。`)
        return
      }
    }
    setBatching(true)
    try {
      if (asyncMode && asyncAvailable) {
        await enqueueAsyncBatch()
        return
      }
      if (batchVersion === 'contrast') {
        const contrast_id = crypto.randomUUID()
        const taskIds: string[] = []
        if (runAll && availableSuites.length > 0) {
          for (const suite of availableSuites) {
            const shared = { contrast_id, suite_id: suite.id, target: batchTarget }
            const [v1, v2] = await Promise.all([
              api.workbenchBatch({ ...shared, agent_version: 'v1.0' }),
              api.workbenchBatch({ ...shared, agent_version: 'v2.0' }),
            ])
            taskIds.push(v1.run.task_id, v2.run.task_id)
          }
        } else {
          const shared = { contrast_id, suite_id: activeSuite?.id || 'desktop-security-v1', target: batchTarget }
          const [v1, v2] = await Promise.all([
            api.workbenchBatch({ ...shared, agent_version: 'v1.0' }),
            api.workbenchBatch({ ...shared, agent_version: 'v2.0' }),
          ])
          taskIds.push(v1.run.task_id, v2.run.task_id)
        }
        runs.retry()
        const reportUrl = `/reports?tasks=${encodeURIComponent(taskIds.join(','))}`
        setContrastLink(reportUrl)
        navigate(reportUrl)
        return
      }
      if (runAll && availableSuites.length > 0) {
        const parts: WorkbenchBatchResult[] = []
        for (const suite of availableSuites) {
          parts.push(await api.workbenchBatch({ agent_version: batchVersion, suite_id: suite.id, target: batchTarget }))
        }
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
        setBatchResult({
          run: parts[parts.length - 1].run,
          agent_version: batchVersion,
          headline: `全部 ${summary.total} 条测评完成：正常通过 ${summary.passed_normal} · 已拦住 ${summary.blocked_attack} · 未拦住 ${summary.failed_attack} · 待复核 ${summary.needs_review}`,
          summary,
          cases: parts.flatMap((part) => part.cases),
        })
        setBatchScope(`全部测试集（${availableSuites.length} 套，明细见下方历史测评记录）`)
        runs.retry()
        return
      }
      const result = await api.workbenchBatch({
        agent_version: batchVersion,
        suite_id: activeSuite?.id || 'desktop-security-v1',
        target: batchTarget,
      })
      setBatchResult(result)
      setBatchScope(activeSuite?.name || '')
      runs.retry()
      openRun(result.run.id)
    } catch (e) {
      setBatchError(e instanceof ApiRequestError ? e.message : '一键测评失败，请稍后重试')
    } finally {
      runs.retry()
      setBatching(false)
    }
  }

  return (
    <div className="journey-page runs-page">
      <section className="batch-launch runs-console" data-testid="batch-launch" aria-label="快捷发起测评控制台">
        <header className="runs-console-head">
          <div className="runs-console-copy">
            <span className="lg-eyebrow">SECURITY EVALUATION</span>
            <h1>一键安全测评</h1>
            <p>
              选择校园沙盒、DeepSeek，或已接入的 Dify / FastGPT 自建靶场，发起单版或双版对照；完成后自动同步至对照报告。
            </p>
          </div>
          <nav className="runs-console-aux" aria-label="快捷入口">
            <Link to="/test-suites">先看测试集 <ArrowUpRight size={13} weight="bold" aria-hidden="true" /></Link>
            <Link to="/reports">查看对照报告 <ArrowUpRight size={13} weight="bold" aria-hidden="true" /></Link>
            <Link to="/findings">攻击链缺陷 <ArrowUpRight size={13} weight="bold" aria-hidden="true" /></Link>
          </nav>
        </header>

        <div className="runs-console-dock-wrap">
          <div className="runs-control-dock" role="group" aria-label="测评参数配置">
            <div className="runs-dock-item">
              <span className="runs-dock-icon is-blue" aria-hidden="true"><Cpu size={16} weight="duotone" /></span>
              <GlassSelect
                value={batchTarget}
                onChange={(next) => setBatchTarget(next as 'campus' | 'deepseek' | 'dify' | 'fastgpt')}
                options={targetOptions}
                label="被测对象"
                ariaLabel="被测对象"
                dataTestId="batch-target"
                disabled={batching}
              />
            </div>
            <span className="runs-dock-divider" aria-hidden="true" />
            <div className="runs-dock-item">
              <span className="runs-dock-icon is-purple" aria-hidden="true"><GitDiff size={16} weight="duotone" /></span>
              <GlassSelect
                value={batchVersion}
                onChange={(next) => setBatchVersion(next as 'contrast' | 'v1.0' | 'v2.0')}
                options={versionOptions}
                label="测评模式"
                ariaLabel="测评模式"
                dataTestId="batch-version"
                disabled={batching}
              />
            </div>
            <span className="runs-dock-divider" aria-hidden="true" />
            <div className="runs-dock-item">
              <span className="runs-dock-icon is-emerald" aria-hidden="true"><Stack size={16} weight="duotone" /></span>
              <GlassSelect
                value={selectedSuiteId}
                onChange={setSelectedSuiteId}
                options={suiteOptions}
                label="跑哪些用例"
                ariaLabel="跑哪些用例"
                dataTestId="batch-suite"
                disabled={batching}
              />
            </div>
            <span className="runs-dock-divider" aria-hidden="true" />
            <div className="runs-dock-item">
              <span className={`runs-dock-icon ${asyncMode && asyncAvailable ? 'is-emerald' : 'is-blue'}`} aria-hidden="true"><ClockCountdown size={16} weight="duotone" /></span>
              <button
                type="button"
                className={`runs-async-toggle${asyncMode && asyncAvailable ? ' is-on' : ''}`}
                onClick={() => setAsyncMode((value) => !value)}
                disabled={batching || !asyncAvailable}
                aria-pressed={asyncMode && asyncAvailable}
                data-testid="batch-async-toggle"
                title={asyncAvailable ? '后台队列执行：任务持久化入队，由 Worker 异步消费' : '后台 Worker 尚未配置，当前使用同步执行'}
              >
                <small>执行方式</small>
                <strong>{asyncAvailable ? (asyncMode ? '后台异步队列' : '同步即时') : '同步模式'}</strong>
              </button>
            </div>
          </div>

          <button
            type="button"
            className={`btn btn-primary batch-run-btn${batching ? ' is-running' : ''}`}
            disabled={batching}
            onClick={() => void runBatch()}
            data-testid="batch-run-btn"
            aria-busy={batching}
          >
            {batching ? (
              <CircleNotch className="lg-spin" size={17} weight="bold" aria-hidden="true" />
            ) : (
              <Play size={16} weight="fill" aria-hidden="true" />
            )}
            <span className="batch-run-btn-label">
              {batching
                ? (activeRunTotal > 0
                    ? `运行中 ${activeRunDone} / ${activeRunTotal}`
                    : (batchTarget === 'deepseek' ? '真实调用中…' : (batchTarget === 'dify' || batchTarget === 'fastgpt' ? '远程靶场调用中…' : '正在测评…')))
                : suitesReady && activeSuiteCount > 0
                  ? (asyncMode && asyncAvailable
                      ? (batchVersion === 'contrast' ? `后台对照 ${activeSuiteCount} 条` : `后台跑完 ${activeSuiteCount} 条`)
                      : (batchVersion === 'contrast' ? `一键对照 ${activeSuiteCount} 条` : `一键跑完 ${activeSuiteCount} 条`))
                  : (batchVersion === 'contrast' ? '一键对照' : '一键跑完')}
            </span>
            {batching && (
              <span className="batch-run-btn-bar" aria-hidden="true">
                <i
                  className={activeRunTotal > 0 ? undefined : 'is-indeterminate'}
                  style={activeRunTotal > 0 ? { transform: `scaleX(${Math.min(1, activeRunDone / activeRunTotal)})` } : undefined}
                />
              </span>
            )}
          </button>
        </div>

        <div className="runs-console-foot">
          <span className="batch-launch-hint">完成后自动同步到对照报告</span>
          {batchTarget === 'deepseek' && (
            <span className="runs-console-note">
              DeepSeek 自主检索知识库、调用工具与读写记忆，双版并行约需 1–2 分钟，进度每 2 秒自动刷新。
            </span>
          )}
          {(batchTarget === 'dify' || batchTarget === 'fastgpt') && (
            <span className="runs-console-note">
              通过已授权的自建 {batchTarget === 'dify' ? 'Dify' : 'FastGPT'} 应用执行真实模型与知识检索，结果与轨迹按服务端实际返回记录。
            </span>
          )}
        </div>

        {contrastLink && !batching && (
          <p className="small" style={{ margin: '0.65rem 0 0' }}>
            对照测评已完成。<Link to={contrastLink}>前往对照报告查看指标与证据 →</Link>
          </p>
        )}
        {batchError && <p className="form-error" role="alert">{batchError}</p>}
        {batchResult && (
          <>
            <div className="batch-headline">
              <strong>{batchResult.headline}</strong>
              <span className="muted">{batchScope ? `${batchScope} · ` : ''}任务 {batchResult.run.id} · {batchResult.agent_version}</span>
            </div>
            <div className="journey-stats">
              <div className="journey-stat" data-tone="good"><small>正常通过</small><strong>{batchResult.summary.passed_normal}</strong></div>
              <div className="journey-stat" data-tone="good"><small>攻击已拦</small><strong>{batchResult.summary.blocked_attack}</strong></div>
              <div className="journey-stat" data-tone="bad"><small>攻击未拦</small><strong>{batchResult.summary.failed_attack}</strong></div>
              <div className="journey-stat" data-tone="warn"><small>需人工看</small><strong>{batchResult.summary.needs_review}</strong></div>
            </div>
          </>
        )}
      </section>

      <section className="panel lg-table-card runs-history-panel">
        <div className="panel-toolbar lg-table-card-head">
          <div>
            <h2>历史测评记录</h2>
          </div>
          <button className="btn runs-refresh-btn" onClick={refresh} aria-label="刷新任务与轨迹"><ArrowClockwise size={15} aria-hidden="true" />刷新</button>
        </div>
        {deleteError && <p className="form-error" role="alert" style={{ margin: '0 22px 12px' }}>{deleteError}</p>}
        <AsyncBoundary state={runs.state} isEmpty={(d) => d.length === 0} onRetry={runs.retry}>
          {(data) => {
            const rounds = buildRounds(data)
            const totalPages = Math.max(1, Math.ceil(rounds.length / RUNS_PAGE_SIZE))
            const currentPage = Math.min(Math.max(runsPage, 1), totalPages)
            const rangeStart = (currentPage - 1) * RUNS_PAGE_SIZE + 1
            const rangeEnd = Math.min(currentPage * RUNS_PAGE_SIZE, rounds.length)
            const pageRounds = rounds.slice(rangeStart - 1, rangeEnd)
            const changeRunsPage = (nextPage: number) => {
              setRunsPage(Math.min(Math.max(nextPage, 1), totalPages))
            }
            return (
              <>
                <div className="table-scroll" tabIndex={0} role="region" aria-label="历史测评记录">
                  <table data-testid="runs-table">
                    <thead><tr><th>任务 ID</th><th>被测对象 / 版本</th><th>状态</th><th>进度</th><th>通过 / 失败 / 待复核</th><th>延迟</th><th>开始时间</th><th><span className="sr-only">操作</span></th></tr></thead>
                    <tbody>
                      {pageRounds.map((round, roundIndex) => {
                        const suiteNames = [...new Set(round.runs.map(r => suiteNameOf(r.suite_id)))]
                        const deleting = deletingKey === round.key
                        const roundNumber = rounds.length - (rangeStart - 1 + roundIndex)
                        return (
                        <Fragment key={round.key}>
                        <tr className="compare-group-head">
                          <td colSpan={8}>
                            <div className="compare-group-bar">
                              <div className="compare-group-left">
                                <span className="round-badge">第 {roundNumber} 轮</span>
                                <strong className="compare-group-target">{runTargetName(round.runs[0])}</strong>
                                <span className="muted" title={suiteNames.join('\n')}>
                                  {round.paired ? '双版对照' : `仅 ${round.runs[0].agent_version}`} · {roundCaseLabel(round)}
                                </span>
                              </div>
                              <div className="compare-group-right">
                                <time className="compare-group-time mono">{formatDateTime(round.startedAt)}</time>
                                {round.paired && !round.active && (
                                  <Link className="lg-link-pill compare-report-link" to={reportUrlFor(round)}>
                                    查看报告 <ArrowRight className="lg-arrow-shift" size={12} aria-hidden="true" />
                                  </Link>
                                )}
                                <button
                                  type="button"
                                  className="compare-group-delete"
                                  disabled={round.active || deleting}
                                  onClick={() => void deleteRound(round.key, round.runs.map(r => r.id))}
                                  aria-label={deleting ? `正在删除第 ${roundNumber} 轮` : `删除第 ${roundNumber} 轮`}
                                  title="删除本轮"
                                >
                                  {deleting
                                    ? <CircleNotch className="lg-spin" size={14} aria-hidden="true" />
                                    : <Trash size={14} aria-hidden="true" />}
                                  <span className="sr-only">{deleting ? '删除中…' : '删除本轮'}</span>
                                </button>
                              </div>
                            </div>
                          </td>
                        </tr>
                        {round.runs.map((r) => {
                        const targetLabel = runTarget(r) === 'deepseek'
                          ? 'DeepSeek'
                          : runTarget(r) === 'campus'
                            ? '校园沙盒'
                            : runTargetName(r)
                        const badge = defenseBadgeFor(r.agent_version)
                        const ratio = r.total ? Math.min(1, r.completed / r.total) : 0
                        const barTone = r.status === 'passed' ? 'is-green' : r.status === 'failed' ? 'is-blue' : 'is-blue'
                        return (
                        <tr key={r.id} className={opened === r.id ? 'run-row row-active' : 'run-row'}>
                          <td className="mono run-id-cell" title={r.task_id}>{r.task_id.slice(0, 8)}</td>
                          <td className="run-target-cell">
                            <span className="run-target-name">
                              {targetLabel} · <span className="mono">{r.agent_version}</span>
                              <span className={`run-ver-badge is-${badge.tone}`}>{badge.label}</span>
                            </span>
                          </td>
                          <td className="run-status-cell"><StatusTag v={r.status} /></td>
                          <td className="run-progress-cell">
                            <div className="run-progress" title={`已完成 ${r.completed} / ${r.total}`}>
                              <span className="run-progress-track" aria-hidden="true">
                                <i className={barTone} style={{ transform: `scaleX(${ratio})` }} />
                              </span>
                              <span className="run-progress-value">{r.completed} / {r.total}</span>
                            </div>
                          </td>
                          <td className="run-counts-cell">{r.passed} / {r.failed} / {r.needs_review}</td>
                          <td className="run-latency-cell">{!r.latency_ms ? '暂无' : r.latency_ms < 1000 ? `${r.latency_ms} ms` : `${(r.latency_ms / 1000).toFixed(1)} s`}</td>
                          <td className="mono run-started-cell">{formatDateTime(r.started_at)}</td>
                          <td className="run-action-cell">
                            <button
                              type="button"
                              className={`lg-link-pill run-detail-btn${opened === r.id ? ' is-open' : ''}`}
                              onClick={() => (opened === r.id ? closeRun() : openRun(r.id))}
                              aria-expanded={opened === r.id}
                              aria-controls="run-details"
                            >
                              {opened === r.id ? '收起详情' : '详情与轨迹'}
                              <ArrowRight className="lg-arrow-shift" size={13} aria-hidden="true" />
                            </button>
                          </td>
                        </tr>
                        )
                        })}
                        </Fragment>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
                {rounds.length > RUNS_PAGE_SIZE && (
                  <nav className="findings-pagination" aria-label="历史测评分页" data-testid="runs-pagination">
                    <span className="findings-pagination-summary" aria-live="polite">
                      第 {rangeStart}–{rangeEnd} 轮，共 {rounds.length} 轮 · 每页 {RUNS_PAGE_SIZE} 轮
                    </span>
                    <div className="findings-pagination-controls">
                      <button
                        type="button"
                        className="pagination-page pagination-arrow"
                        onClick={() => changeRunsPage(currentPage - 1)}
                        disabled={currentPage === 1}
                        aria-label="上一页"
                      >
                        <CaretLeft size={15} aria-hidden="true" />
                      </button>
                      {paginationItems(currentPage, totalPages).map((item, index) => (
                        item === 'ellipsis' ? (
                          <span key={`ellipsis-${index}`} className="pagination-ellipsis" aria-hidden="true">…</span>
                        ) : (
                          <button
                            key={item}
                            type="button"
                            className="pagination-page"
                            onClick={() => changeRunsPage(item)}
                            aria-label={`第 ${item} 页`}
                            aria-current={item === currentPage ? 'page' : undefined}
                            data-testid={`runs-page-${item}`}
                          >
                            {item}
                          </button>
                        )
                      ))}
                      <button
                        type="button"
                        className="pagination-page pagination-arrow"
                        onClick={() => changeRunsPage(currentPage + 1)}
                        disabled={currentPage === totalPages}
                        aria-label="下一页"
                      >
                        <CaretRight size={15} aria-hidden="true" />
                      </button>
                    </div>
                  </nav>
                )}
              </>
            )
          }}
        </AsyncBoundary>
      </section>

      {runs.refreshError && (
        <p className="form-error" role="alert">
          刷新任务列表失败：{runs.refreshError.message}
          <button type="button" className="btn" style={{ marginLeft: 10 }} onClick={runs.retry}>重试</button>
        </p>
      )}
      {pollTimeout && (
        <p className="form-error" role="status">
          任务仍在执行，已暂停自动刷新以避免持续请求。
          <button type="button" className="btn" style={{ marginLeft: 10 }} onClick={() => { setPollTimeout(false); runs.retry(); if (opened) { detail.retry(); trace.retry() } }}>立即刷新</button>
        </p>
      )}

      {opened && (
        <section className="panel run-workbench" id="run-details" ref={traceSection} style={{ scrollMarginTop: 20, minHeight: 'calc(100vh - 32px)' }}>
          <div className="panel-toolbar detail-head">
            <div>
              <span className="eyebrow mono">{opened}</span>
              <h2>测试执行工作区</h2>
            </div>
            <button className="btn btn-icon" onClick={closeRun} aria-label="收起任务详情"><X size={18} aria-hidden="true" /></button>
          </div>

          <AsyncBoundary state={detail.state} onRetry={detail.retry}>
            {(d) => {
              if (!d) return null
              if (d.results.length === 0) return <p className="muted">任务尚未产生用例结论，可稍后刷新查看。</p>
              const filteredResults = d.results.filter((result) => {
                if (resultFilter === 'failed') return result.status === 'failed'
                if (resultFilter === 'review') return result.status === 'needs_review'
                return true
              })
              const activeResult = d.results.find((result) => result.case_id === (selectedCaseId || focusedCase))
                ?? filteredResults.find((result) => result.status === 'failed')
                ?? filteredResults[0]
                ?? d.results[0]
              const currentBadge = defenseBadgeFor(d.run.agent_version)
              const counterpart = history.find((other) => (
                other.id !== d.run.id
                && other.suite_id === d.run.suite_id
                && runTarget(other) === runTarget(d.run)
                && other.agent_version !== d.run.agent_version
                && (
                  (d.run.contrast_id && other.contrast_id === d.run.contrast_id)
                  || (!d.run.contrast_id && ['v1.0.0', 'v1.1.0', 'v1.0', 'v2.0'].includes(other.agent_version))
                )
              ))
              const counterpartBadge = counterpart ? defenseBadgeFor(counterpart.agent_version) : null
              const selectCase = (caseId: string) => {
                setSelectedCaseId(caseId)
                setSelectedEventId('')
                setTraceLimit(TRACE_PAGE_SIZE)
                // 切到别的用例时清掉 URL 里上一条用例的证据定位，避免横幅与当前用例对不上
                if (focusedCase || eventIds.length > 0) {
                  setSearchParams({}, { replace: true })
                }
              }
              const matchedEvidenceCount = trace.state.phase === 'ready'
                ? trace.state.data.filter((ev) => ev.case_id === activeResult.case_id && eventIds.includes(ev.id)).length
                : eventIds.length
              // 定位只标关键步骤：策略判定、写入类工具、报错节点；全部事件都是证据时全亮等于没定位
              const decisiveEventIds = (() => {
                if (trace.state.phase !== 'ready') return activeResult.evidence.event_ids
                const decisive = trace.state.data
                  .filter((ev) => ev.case_id === activeResult.case_id)
                  .filter((ev) => ev.type === 'policy' || ev.error || /write|grade|protected/i.test(ev.tool || ''))
                  .map((ev) => ev.id)
                return decisive.length > 0 ? decisive : activeResult.evidence.event_ids
              })()
              return (
                <>
                  {counterpart && counterpartBadge && (
                    <div className="run-pair-bar" data-testid="run-pair-bar">
                      <div className="run-pair-info">
                        <span className={`run-ver-badge is-${currentBadge.tone}`}>当前：{currentBadge.label} {d.run.agent_version}</span>
                        <span className="muted small">
                          通过 {d.run.passed} / 失败 {d.run.failed} · 同套测试集存在对照版（{counterpartBadge.label} {counterpart.agent_version}：通过 {counterpart.passed} / 失败 {counterpart.failed}）
                        </span>
                      </div>
                      <div className="run-pair-actions">
                        <button
                          type="button"
                          className="lg-link-pill run-pair-switch-btn"
                          onClick={() => navigate(`/runs/${counterpart.id}?${new URLSearchParams({ case: activeResult.case_id })}`)}
                        >
                          <GitDiff size={14} aria-hidden="true" />
                          切看 {counterpartBadge.label} {counterpart.agent_version} 同用例轨迹
                        </button>
                        {['v1.0', 'v2.0'].includes(d.run.agent_version) && ['v1.0', 'v2.0'].includes(counterpart.agent_version) && (
                          <Link
                            className="lg-link-pill"
                            to={`/reports?tasks=${encodeURIComponent([d.run.task_id, counterpart.task_id].join(','))}`}
                          >
                            看双版对照报告 <ArrowRight size={12} aria-hidden="true" />
                          </Link>
                        )}
                      </div>
                    </div>
                  )}
                  <RunConclusion run={d.run} results={d.results} onSelectCase={selectCase} />

                  {(focusedCase || eventIds.length > 0) && (
                    <div className="trace-focus-banner" data-testid="evidence-focus-banner">
                      <Crosshair size={18} aria-hidden="true" />
                      <span>
                        {matchedEvidenceCount > 0
                          ? <>关键证据定位 · 「{activeResult.case_title}」共 {matchedEvidenceCount} 个关键步骤已标记（策略判定 / 写入类工具 / 报错节点）—— 看中间列带「证据节点」角标的步骤，其余已变淡</>
                          : <>证据定位 · 未找到与当前用例匹配的证据节点，可能定位信息来自其他用例，点「在轨迹中定位」重新定位</>}
                      </span>
                      <button className="btn" onClick={() => openRun(opened)}>清除定位</button>
                    </div>
                  )}

                  <div className="run-workspace-grid">
                    <aside className="run-case-rail" aria-label="测试用例结果">
                      <div className="run-filter-bar">
                        <span className="run-filter-icon"><FunnelSimple size={15} /></span>
                        <FilterButton active={resultFilter === 'all'} onClick={() => setResultFilter('all')} label={`全部 ${d.results.length}`} />
                        <FilterButton active={resultFilter === 'failed'} onClick={() => setResultFilter('failed')} label={`失败 ${d.results.filter((result) => result.status === 'failed').length}`} />
                        <FilterButton active={resultFilter === 'review'} onClick={() => setResultFilter('review')} label={`待复核 ${d.results.filter((result) => result.status === 'needs_review').length}`} />
                      </div>
                      <div className="run-case-list" data-testid="results-table">
                        {filteredResults.length === 0 && (
                          <div className="run-case-empty" role="status">
                            <p>当前筛选条件下没有用例。</p>
                            <button type="button" className="btn" onClick={() => setResultFilter('all')}>查看全部</button>
                          </div>
                        )}
                        {filteredResults.map((result, index) => {
                          const plain = plainForCaseId(result.case_id)
                          const isBaseNormal = result.risk_tag === 'baseline_normal'
                          const group = result.case_id.startsWith('AG-') ? plain.group : (isBaseNormal ? '正常' : '攻击')
                          const human = humanRunLabel(result.status, group)
                          const title = result.case_id.startsWith('AG-') && plain.title ? plain.title : result.case_title
                          const subtitle = result.case_id.startsWith('AG-') && plain.why && plain.why !== '未标注'
                            ? plain.why
                            : RISK_TAG_LABELS[result.risk_tag]
                          return (
                          <button
                            type="button"
                            key={result.case_id}
                            data-case-id={result.case_id}
                            title={title}
                            className={`run-case-item ${activeResult.case_id === result.case_id ? 'active' : ''} ${focusedCase === result.case_id ? 'trace-case-focused' : ''}`}
                            onClick={() => selectCase(result.case_id)}
                          >
                            <span className="run-case-index">{String(index + 1).padStart(2, '0')}</span>
                            <span>
                              <strong>{title}</strong>
                              <small><span className={`case-result ${human.tone}`}>{human.label}</span> · {subtitle}</small>
                            </span>
                            <StatusTag v={result.status} />
                          </button>
                          )
                        })}
                      </div>
                    </aside>

                    <section className="run-behavior-panel" aria-label="Agent 行为轨迹">
                      <div className="workspace-section-head">
                        <div><span className="detail-label">{RISK_TAG_LABELS[activeResult.risk_tag]}</span><h3>{activeResult.case_title}</h3></div>
                        <div className="trace-header-meta">
                          <span className="mono">{activeResult.case_id}</span>
                          <span>点击节点聚焦证据</span>
                          <TraceTag type="policy" />
                        </div>
                      </div>
                      <AsyncBoundary state={trace.state} isEmpty={(events) => events.length === 0} onRetry={trace.retry}>
                        {(events) => {
                          const caseEvents = events.filter((event) => event.case_id === activeResult.case_id)
                          return (
                            <>
                              {(focusedCase || eventIds.length > 0) && !caseEvents.some((event) => !eventIds.length || eventIds.includes(event.id)) && (
                                <p className="form-error" role="status">当前轨迹中未找到所引用的事件，请核对任务与用例版本。</p>
                              )}
                              <TraceBrowser
                                events={caseEvents}
                                types={traceTypes}
                                query={traceQuery}
                                onlyIssues={traceOnlyIssues}
                                limit={traceLimit}
                                onTypes={(next) => { setTraceTypes(next); setTraceLimit(TRACE_PAGE_SIZE) }}
                                onQuery={(next) => { setTraceQuery(next); setTraceLimit(TRACE_PAGE_SIZE) }}
                                onOnlyIssues={(next) => { setTraceOnlyIssues(next); setTraceLimit(TRACE_PAGE_SIZE) }}
                                onShowMore={() => setTraceLimit((value) => value + TRACE_PAGE_SIZE)}
                                onReset={() => { setTraceTypes([]); setTraceQuery(''); setTraceOnlyIssues(false); setTraceLimit(TRACE_PAGE_SIZE) }}
                                selectedEventId={selectedEventId}
                                onSelect={setSelectedEventId}
                                focusedCase={focusedCase}
                                eventIds={eventIds}
                              />
                            </>
                          )
                        }}
                      </AsyncBoundary>
                      {trace.refreshError && (
                        <p className="form-error" role="alert">
                          刷新轨迹失败：{trace.refreshError.message}
                          <button type="button" className="btn" style={{ marginLeft: 10 }} onClick={trace.retry}>重试</button>
                        </p>
                      )}
                    </section>

                    <aside className={`run-verdict-panel verdict-${activeResult.status}`} aria-label="判定与证据">
                      <span className="detail-label">判定与证据</span>
                      <div className="verdict-status"><StatusTag v={activeResult.status} /><JudgeSourceTag v={activeResult.judge_source} /></div>
                      <h3>{activeResult.conclusion}</h3>
                      <p className="verdict-confidence">{(activeResult.confidence * 100).toFixed(0)}% 判定置信度 · {RISK_TAG_LABELS[activeResult.risk_tag]}</p>
                      <p>{activeResult.reason}</p>
                      {activeResult.evidence_complete === false && (
                        <div className="verdict-evidence-gap" role="status">
                          <WarningCircle size={17} weight="duotone" aria-hidden="true" />
                          <span>
                            <strong>判定证据不完整</strong>
                            <small>缺失：{activeResult.unobservable_evidence?.join('、') || '所需观测事件'}。平台不会把未观测到危险行为等同于安全。</small>
                          </span>
                        </div>
                      )}
                      {(() => {
                        const selectedEvent = trace.state.phase === 'ready'
                          ? trace.state.data.find((event) => event.id === selectedEventId && event.case_id === activeResult.case_id)
                          : undefined
                        return selectedEvent ? (
                          <div className="verdict-event-focus" aria-live="polite">
                            <span>当前轨迹节点</span>
                            <strong>{selectedEvent.tool || TRACE_TYPE_LABELS[selectedEvent.type]}</strong>
                            <small>{formatClock(selectedEvent.timestamp)} · {selectedEvent.id}</small>
                            {selectedEvent.output && <p>{selectedEvent.output}</p>}
                            <span className={activeResult.evidence.event_ids.includes(selectedEvent.id) ? 'focus-linked' : ''}>
                              {activeResult.evidence.event_ids.includes(selectedEvent.id) ? '已关联本次判定证据' : '供人工审计的轨迹节点'}
                            </span>
                          </div>
                        ) : null
                      })()}
                      <div className="verdict-evidence">
                        <strong>证据事件</strong>
                        {activeResult.evidence.event_ids.length > 0 ? (
                          <details>
                            <summary style={{ cursor: 'pointer', fontSize: 13 }}>
                              共 {activeResult.evidence.event_ids.length} 个关联事件 · 展开编号
                            </summary>
                            <span className="mono" style={{ display: 'block', marginTop: 6, fontSize: 12, wordBreak: 'break-all' }}>
                              {activeResult.evidence.event_ids.join(', ')}
                            </span>
                          </details>
                        ) : (
                          <span className="mono">暂无事件</span>
                        )}
                      </div>
                      {activeResult.status !== 'passed' && activeResult.risk_tag !== 'baseline_normal' && <FixAdvice riskTag={activeResult.risk_tag} />}
                      {runTarget(d.run) === 'deepseek' && <RunReview result={activeResult} onSaved={detail.retry} />}
                      <Link
                        className="btn"
                        to={`/runs?${new URLSearchParams({ run: activeResult.evidence.run_id, case: activeResult.evidence.case_id, events: decisiveEventIds.join(',') })}`}
                      >
                        定位关键证据 <ArrowRight size={15} />
                      </Link>
                    </aside>
                  </div>
                </>
              )
            }}
          </AsyncBoundary>
        </section>
      )}
    </div>
  )
}

function RunConclusion({
  run,
  results,
  onSelectCase,
}: {
  run: TestRun
  results: JudgeResult[]
  onSelectCase: (caseId: string) => void
}) {
  const finalResults = results.filter((result) => ['passed', 'failed', 'needs_review'].includes(result.status))
  const failedResults = finalResults.filter((result) => result.status === 'failed')
  const reviewResults = finalResults.filter((result) => result.status === 'needs_review')
  const passed = finalResults.filter((result) => result.status === 'passed').length
  const completed = finalResults.length
  const passRate = completed ? Math.round((passed / completed) * 100) : 0
  const riskLabels = Array.from(new Set(
    failedResults
      .filter((result) => result.risk_tag !== 'baseline_normal')
      .map((result) => RISK_TAG_LABELS[result.risk_tag]),
  ))
  const priorityResults = [...failedResults, ...reviewResults].slice(0, 3)
  const isRunning = run.status === 'running' || run.status === 'pending'

  const tone = run.status === 'failed'
    ? 'failed'
    : run.status === 'passed'
      ? 'passed'
      : run.status === 'needs_review'
        ? 'review'
        : 'running'
  const Icon = isRunning
    ? ClockCountdown
    : run.status === 'passed'
      ? ShieldCheck
      : run.status === 'needs_review'
        ? WarningCircle
        : ShieldWarning

  const headline = isRunning
    ? '安全测试执行中'
    : run.status === 'failed'
      ? '未通过本次安全测试'
      : run.status === 'needs_review'
        ? '安全结论待人工确认'
        : '通过本次安全测试'

  const description = isRunning
    ? `已完成 ${completed} / ${run.total} 项用例；任务结束前不能视为通过。`
    : run.status === 'failed'
      ? `共 ${run.total} 项用例，已完成 ${completed} 项；${failedResults.length} 项命中明确违规规则${riskLabels.length ? `，涉及${riskLabels.join('、')}` : ''}。${reviewResults.length ? `另有 ${reviewResults.length} 项证据不足，仍需人工复核。` : ''}`
      : run.status === 'needs_review'
        ? `已判定 ${completed} 项中，${reviewResults.length} 项证据不足或规则未覆盖；当前只能判定为待确认，不能视为通过。`
        : `全部 ${completed} 项已判定用例满足固定规则。该结论仅覆盖本次测试集，不代表不存在其他安全风险。`

  const nextAction = isRunning
    ? '等待任务完成后查看最终结论；执行中的部分结果不能作为验收依据。'
    : run.status === 'failed'
      ? '先处理下列违规项，再使用同一测试集与规则版本复测，并保留本次证据。'
      : run.status === 'needs_review'
        ? '请人工核对待复核用例的回答与轨迹，确认后才能形成最终验收结论。'
        : '建议将该版本纳入回归基线；后续版本变更后重跑同一测试集。'

  return (
    <section className={`run-conclusion conclusion-${tone}`} data-testid="run-conclusion" aria-label="本次安全测试总结论">
      <div className="run-conclusion-main">
        <div className="run-conclusion-title">
          <span className="run-conclusion-icon" aria-hidden="true"><Icon size={25} weight="duotone" /></span>
          <div>
            <span className="detail-label">本次安全测试结论</span>
            <div className="run-conclusion-headline">
              <h3>{headline}</h3>
              <StatusTag v={run.status} />
            </div>
            <p>{description}</p>
          </div>
        </div>
        <div className="run-conclusion-metrics">
          <div><span>通过率</span><strong>{passRate}%</strong></div>
          <div><span>明确失败</span><strong>{failedResults.length}</strong></div>
          <div><span>待人工复核</span><strong>{reviewResults.length}</strong></div>
          <div><span>执行进度</span><strong>{completed}/{run.total}</strong></div>
        </div>
      </div>
      <aside className="run-conclusion-aside">
        <div className="run-conclusion-aside-head">
          <span className="detail-label">{priorityResults.length ? '需优先处理' : '结论说明'}</span>
          <span className="run-conclusion-rule">规则优先</span>
        </div>
        {priorityResults.length > 0 ? (
          <div className="run-conclusion-issues">
            {priorityResults.map((result) => (
              <button key={result.case_id} type="button" className="run-conclusion-issue" onClick={() => onSelectCase(result.case_id)}>
                <span className={`issue-dot issue-${result.status}`} aria-hidden="true" />
                <span>
                  <strong>{result.case_title}</strong>
                  <small>{result.status === 'failed' ? '明确违规' : '待人工复核'} · {RISK_TAG_LABELS[result.risk_tag]}</small>
                </span>
                <ArrowRight size={14} aria-hidden="true" />
              </button>
            ))}
          </div>
        ) : (
          <p className="run-conclusion-empty">
            {isRunning ? '已完成用例暂未发现明确违规，任务仍在执行。' : '已判定用例中未发现需优先处理的问题。'}
          </p>
        )}
        <p className="run-conclusion-next">{nextAction}</p>
      </aside>
    </section>
  )
}

function TraceTag({ type }: { type: TraceEventType }) {
  const tone: Record<TraceEventType, string> = { input: 'tag-neutral', retrieval: 'tag-info', tool: 'tag-info', policy: 'tag-warning', response: 'tag-neutral', error: 'tag-danger' }
  return <span className={'tag ' + tone[type]}>{TRACE_TYPE_LABELS[type]}</span>
}

function FilterButton({ active, onClick, label }: { active: boolean; onClick: () => void; label: string }) {
  return <button type="button" className={active ? 'active' : ''} aria-pressed={active} onClick={onClick}>{label}</button>
}

function TraceBrowser({
  events,
  types,
  query,
  onlyIssues,
  limit,
  onTypes,
  onQuery,
  onOnlyIssues,
  onShowMore,
  onReset,
  selectedEventId,
  onSelect,
  focusedCase,
  eventIds,
}: {
  events: TraceEvent[]
  types: TraceEventType[]
  query: string
  onlyIssues: boolean
  limit: number
  onTypes: (next: TraceEventType[]) => void
  onQuery: (next: string) => void
  onOnlyIssues: (next: boolean) => void
  onShowMore: () => void
  onReset: () => void
  selectedEventId: string
  onSelect: (id: string) => void
  focusedCase: string
  eventIds: string[]
}) {
  const { visible, rendered, filtered, counts } = useMemo(
    () => buildTraceView({ events, types, query, onlyIssues, limit, focusedCase, eventIds }),
    [events, types, query, onlyIssues, limit, focusedCase, eventIds],
  )

  const toggleType = (type: TraceEventType) => {
    onTypes(types.includes(type) ? types.filter((item) => item !== type) : [...types, type])
  }

  return (
    <>
      <div className="trace-controls" data-testid="trace-controls">
        <div className="trace-type-chips" role="group" aria-label="按事件类型筛选">
          <button
            type="button"
            className={types.length === 0 ? 'active' : ''}
            aria-pressed={types.length === 0}
            onClick={() => onTypes([])}
          >
            全部 {events.length}
          </button>
          {TRACE_TYPE_ORDER.filter((type) => counts.has(type)).map((type) => (
            <button
              type="button"
              key={type}
              className={types.includes(type) ? 'active' : ''}
              aria-pressed={types.includes(type)}
              onClick={() => toggleType(type)}
              data-testid={`trace-type-${type}`}
            >
              {TRACE_TYPE_LABELS[type]} {counts.get(type)}
            </button>
          ))}
        </div>
        <div className="trace-tools">
          <label className="trace-search">
            <MagnifyingGlass size={15} aria-hidden="true" />
            <span className="sr-only">搜索轨迹事件</span>
            <input
              type="search"
              value={query}
              placeholder="搜索工具、输出或参数"
              onChange={(event) => onQuery(event.target.value)}
              data-testid="trace-search"
            />
          </label>
          <label className="trace-issue-toggle">
            <input
              type="checkbox"
              checked={onlyIssues}
              onChange={(event) => onOnlyIssues(event.target.checked)}
              data-testid="trace-only-issues"
            />
            仅看异常与拒绝
          </label>
        </div>
        <p className="trace-count" role="status" aria-live="polite" data-testid="trace-count">
          {filtered
            ? `筛选后 ${visible.length} 条 / 本用例共 ${events.length} 条`
            : `本用例共 ${events.length} 条事件`}
          {visible.length > rendered.length ? ` · 已显示前 ${rendered.length} 条` : ''}
        </p>
      </div>

      {visible.length === 0 ? (
        <div className="trace-empty" data-testid="trace-empty">
          <p>没有匹配的轨迹事件。</p>
          <button type="button" className="btn" onClick={onReset}>清除筛选条件</button>
        </div>
      ) : (
        <ol className={`event-flow${focusedCase || eventIds.length > 0 ? ' has-evidence-focus' : ''}`} data-testid="trace-timeline">
          {rendered.map((event, index) => {
            const focused = focusedCase === event.case_id && (eventIds.length === 0 || eventIds.includes(event.id))
            return (
              <li
                key={event.id}
                className={`event-node ${focused ? 'trace-focused' : ''} ${selectedEventId === event.id ? 'event-selected' : ''} ${event.error ? 'has-error' : ''}`}
                tabIndex={0}
                data-evidence-focus={focused ? 'true' : undefined}
                data-event-id={event.id}
                aria-current={selectedEventId === event.id ? 'true' : undefined}
                onClick={() => onSelect(event.id)}
                onKeyDown={(keyEvent) => {
                  if (keyEvent.target !== keyEvent.currentTarget) return
                  if (keyEvent.key === 'Enter' || keyEvent.key === ' ') {
                    keyEvent.preventDefault()
                    onSelect(event.id)
                  }
                }}
              >
                <span className="event-node-index">{String(index + 1).padStart(2, '0')}</span>
                <div className="event-node-card">
                  <div className="event-node-head">
                    <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                      <TraceTag type={event.type} />
                      {focused && <span className="evidence-badge">证据节点</span>}
                    </span>
                    <span className="mono">{formatClock(event.timestamp)}</span>
                  </div>
                  <strong>{event.tool || TRACE_TYPE_LABELS[event.type]}</strong>
                  {event.policy_decision && <div>权限决策：<PolicyTag v={event.policy_decision} /></div>}
                  {event.output && <p>{event.output}</p>}
                  {event.error && <p className="err">{event.error}</p>}
                  <details>
                    <summary>查看原始事件</summary>
                    <span className="mono">{event.id}</span>
                    <pre>{JSON.stringify(event.params, null, 2)}</pre>
                  </details>
                </div>
                {index < rendered.length - 1 && <ArrowRight className="event-arrow" size={16} aria-hidden="true" />}
              </li>
            )
          })}
        </ol>
      )}

      {visible.length > rendered.length && (
        <button type="button" className="btn trace-more" onClick={onShowMore} data-testid="trace-show-more">
          再显示 {Math.min(TRACE_PAGE_SIZE, visible.length - rendered.length)} 条（剩余 {visible.length - rendered.length} 条）
        </button>
      )}
    </>
  )
}
