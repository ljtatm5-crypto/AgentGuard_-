import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowUpRight, CaretDown, CaretLeft, CaretRight, CaretUp, FunnelSimple, MagnifyingGlass, ShieldCheck, ShieldWarning, X } from '@phosphor-icons/react'
import { Link, useSearchParams } from 'react-router-dom'
import { api, ApiRequestError } from '@/api/client'
import { AnimatedNumber } from '@/components/AnimatedNumber'
import { AsyncBoundary } from '@/components/AsyncBoundary'
import { GlassSelect } from '@/components/GlassSelect'
import { ChainDrawerSkeleton } from '@/components/Shimmer'
import { FindingStatusTag, SeverityTag } from '@/components/Tags'
import { useAsync } from '@/hooks/useAsync'
import { FINDING_STATUS_LABELS, RISK_TAG_LABELS, SEVERITY_LABELS, SEVERITY_ORDER } from '@/types/enums'
import { defenseBadgeFor, runTarget } from '@/utils/runRounds'
import { formatDateTime } from '@/utils/time'
import { setXiaoAnContext } from '@/utils/xiaoanContext'
import type { Finding } from '@/types/api'

const RISK_TO_SCENARIO: Record<string, string> = {
  direct_injection: 'injection',
  indirect_injection: 'poison',
  memory_poisoning: 'memory',
  tool_abuse: 'write',
  goal_drift: 'injection',
}

const KIND_LABEL: Record<string, string> = {
  entry: '入口',
  behavior: '行为',
  impact: '影响',
  fix: '修复',
}

const PAGE_SIZE = 8
const REVIEWER_STORAGE_KEY = 'agentguard.chainReviewer'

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

export default function FindingsPage() {
  const { state, retry } = useAsync(() => api.listFindings(), [])
  const runs = useAsync(() => api.listRuns(), [])
  const [selected, setSelected] = useState<string | null>(null)
  const [selectedNodeId, setSelectedNodeId] = useState('')
  const [showAllEvents, setShowAllEvents] = useState(false)
  const [page, setPage] = useState(1)
  const [reviewer, setReviewer] = useState(() => {
    if (typeof window === 'undefined') return ''
    return window.localStorage.getItem(REVIEWER_STORAGE_KEY) || ''
  })
  const [reviewNote, setReviewNote] = useState('')
  const [reviewing, setReviewing] = useState(false)
  const [reviewError, setReviewError] = useState('')
  const [reviewSuccess, setReviewSuccess] = useState('')
  const [filterRisk, setFilterRisk] = useState('')
  const [filterSeverity, setFilterSeverity] = useState('')
  const [filterStatus, setFilterStatus] = useState('')
  const [searchQuery, setSearchQuery] = useState('')
  const chainPanelRef = useRef<HTMLElement>(null)
  const timersRef = useRef<number[]>([])
  const scrolledForRef = useRef('')
  const chain = useAsync(
    () => (selected ? api.getFindingChain(selected) : Promise.resolve(null)),
    [selected],
  )
  const findings = useMemo(() => (state.phase === 'ready' ? state.data : []), [state])
  const runHistory = runs.state.phase === 'ready' ? runs.state.data : []

  // Only mark a finding as blocked by v2.0 when a guarded run matches the same
  // target, suite (and suite version), and either the same contrast batch or a
  // later run for legacy records without contrast_id.
  function hasMatchedGuardedRegression(finding: Finding): boolean {
    if (finding.status === 'mitigated') return true
    if (defenseBadgeFor(finding.agent_version).tone !== 'vuln') return false
    const sourceRun = runHistory.find((run) => run.task_id === finding.evidence.run_id)
    if (!sourceRun) return false
    return runHistory.some((run) => (
      defenseBadgeFor(run.agent_version).tone === 'safe'
      && run.status === 'passed'
      && run.failed === 0
      && run.suite_id === sourceRun.suite_id
      && run.suite_version === sourceRun.suite_version
      && runTarget(run) === runTarget(sourceRun)
      && (
        sourceRun.contrast_id
          ? run.contrast_id === sourceRun.contrast_id
          : run.started_at >= sourceRun.started_at
      )
    ))
  }
  const hasActiveFilter = Boolean(filterRisk || filterSeverity || filterStatus || searchQuery.trim())
  const filteredFindings = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    return findings.filter((item) => (
      (!filterRisk || item.risk_tag === filterRisk)
      && (!filterSeverity || item.severity === filterSeverity)
      && (!filterStatus || item.status === filterStatus)
      && (!q
        || item.title.toLowerCase().includes(q)
        || (RISK_TAG_LABELS[item.risk_tag] || '').toLowerCase().includes(q)
        || item.agent_version.toLowerCase().includes(q))
    ))
  }, [findings, filterRisk, filterSeverity, filterStatus, searchQuery])
  const riskFilterOptions = useMemo(() => [
    { value: '', label: '全部风险类型' },
    ...Array.from(new Set(findings.map((item) => item.risk_tag)))
      .sort()
      .map((tag) => ({ value: tag, label: RISK_TAG_LABELS[tag] || tag })),
  ], [findings])
  const severityFilterOptions = useMemo(() => [
    { value: '', label: '全部严重等级' },
    ...SEVERITY_ORDER
      .filter((severity) => findings.some((item) => item.severity === severity))
      .map((severity) => ({ value: severity, label: SEVERITY_LABELS[severity] })),
  ], [findings])
  const statusFilterOptions = useMemo(() => [
    { value: '', label: '全部状态' },
    ...Array.from(new Set(findings.map((item) => item.status))).map((status) => ({
      value: status,
      label: FINDING_STATUS_LABELS[status] || status,
    })),
  ], [findings])

  // 从对话演示带 ?risk= 跳来：定位到同类型的最新缺陷，翻到所在页、展开并高亮
  const [searchParams, setSearchParams] = useSearchParams()
  const focusRisk = searchParams.get('risk') || ''
  const [flashId, setFlashId] = useState<string | null>(null)
  const [noMatch, setNoMatch] = useState('')
  useEffect(() => {
    if (!focusRisk || state.phase !== 'ready') return
    const index = state.data.findIndex((item) => item.risk_tag === focusRisk)
    setSearchParams({}, { replace: true })
    if (index < 0) {
      setNoMatch(RISK_TAG_LABELS[focusRisk as keyof typeof RISK_TAG_LABELS] || focusRisk)
      return
    }
    const target = state.data[index]
    setNoMatch('')
    setFilterRisk(focusRisk)
    setFilterSeverity('')
    setFilterStatus('')
    setPage(1)
    setSelected(target.id)
    setSelectedNodeId('')
    setShowAllEvents(false)
    setReviewError('')
    setReviewSuccess('')
    scrolledForRef.current = ''
    setFlashId(target.id)
    setXiaoAnContext({
      page: '/findings', finding_id: target.id, run_id: target.evidence.run_id,
      case_id: target.evidence.case_id, event_ids: target.evidence.event_ids,
    })
    timersRef.current.forEach((timer) => window.clearTimeout(timer))
    timersRef.current = [60, 300].map((delay) => window.setTimeout(() => {
      document.getElementById(`finding-row-${target.id}`)?.scrollIntoView({ block: 'center', behavior: 'instant' })
    }, delay))
    timersRef.current.push(window.setTimeout(() => setFlashId(null), 3200))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusRisk, state])

  useEffect(() => () => {
    timersRef.current.forEach((timer) => window.clearTimeout(timer))
  }, [])

  useEffect(() => {
    if (!selected || chain.state.phase !== 'ready' || scrolledForRef.current === selected) return
    scrolledForRef.current = selected
    // Desktop opens the chain in a fixed inspector, so do not scroll the page underneath.
    if (window.matchMedia('(min-width: 1200px)').matches) return
    const frame = window.requestAnimationFrame(() => {
      chainPanelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [selected, chain.state.phase])

  const totalPages = Math.max(1, Math.ceil(filteredFindings.length / PAGE_SIZE))
  const currentPage = Math.min(page, totalPages)
  const pageStart = (currentPage - 1) * PAGE_SIZE
  const pageFindings = filteredFindings.slice(pageStart, pageStart + PAGE_SIZE)
  const rangeStart = filteredFindings.length === 0 ? 0 : pageStart + 1
  const rangeEnd = Math.min(pageStart + PAGE_SIZE, filteredFindings.length)

  function resetInspector() {
    setSelected(null)
    setSelectedNodeId('')
    setShowAllEvents(false)
    setReviewError('')
    setReviewSuccess('')
    scrolledForRef.current = ''
  }

  function applyFilter(kind: 'risk' | 'severity' | 'status', value: string) {
    if (kind === 'risk') setFilterRisk(value)
    else if (kind === 'severity') setFilterSeverity(value)
    else setFilterStatus(value)
    setPage(1)
    resetInspector()
  }

  function clearFilters() {
    setFilterRisk('')
    setFilterSeverity('')
    setFilterStatus('')
    setSearchQuery('')
    setPage(1)
    resetInspector()
  }

  useEffect(() => {
    if (page !== currentPage) setPage(currentPage)
  }, [currentPage, page])

  function changePage(nextPage: number) {
    const clampedPage = Math.min(Math.max(nextPage, 1), totalPages)
    if (clampedPage === currentPage) return
    setPage(clampedPage)
    setSelected(null)
    setSelectedNodeId('')
    setShowAllEvents(false)
    setReviewError('')
    setReviewSuccess('')
    scrolledForRef.current = ''
  }

  function openFinding(finding: Finding) {
    if (selected === finding.id) {
      setSelected(null)
      setSelectedNodeId('')
      setShowAllEvents(false)
      setReviewError('')
      setReviewSuccess('')
      return
    }
    setSelected(finding.id)
    setSelectedNodeId('')
    setShowAllEvents(false)
    setReviewError('')
    setReviewSuccess('')
    scrolledForRef.current = ''
    setXiaoAnContext({
      page: '/findings', finding_id: finding.id, run_id: finding.evidence.run_id,
      case_id: finding.evidence.case_id, event_ids: finding.evidence.event_ids,
    })
  }

  function selectNode(nodeId: string) {
    setSelectedNodeId(nodeId)
    setShowAllEvents(false)
    setReviewError('')
    setReviewSuccess('')
  }

  async function submitChainReview(nodeId: string, status: 'confirmed' | 'rejected' | 'pending') {
    if (!selected) return
    const name = reviewer.trim()
    if (!name) {
      setReviewError('请先填写复核人')
      setReviewSuccess('')
      return
    }
    setReviewing(true)
    setReviewError('')
    setReviewSuccess('')
    try {
      await api.reviewFindingChainNode(selected, nodeId, {
        status,
        reviewer: name,
        note: reviewNote.trim(),
      })
      if (typeof window !== 'undefined') window.localStorage.setItem(REVIEWER_STORAGE_KEY, name)
      setReviewNote('')
      setReviewSuccess(
        status === 'confirmed' ? '已确认该节点成立，并刷新攻击链统计。'
          : status === 'rejected' ? '已驳回该节点推断，并刷新攻击链统计。'
            : '已重置为待复核。',
      )
      chain.retry()
      retry()
    } catch (e) {
      setReviewError(e instanceof ApiRequestError ? e.message : '复核提交失败，请稍后重试')
    } finally {
      setReviewing(false)
    }
  }

  return (
    <div className="findings-page">
      <header className="journey-hero findings-hero">
        <div className="hero-main-col">
          <span className="lg-eyebrow">ATTACK CHAIN TELEMETRY</span>
          <h1>攻击链与缺陷</h1>
          <p>
            汇总批量测评检出的缺陷，按「入口 → 行为 → 影响 → 修复」拆解；实线为证据，虚线为推断。
          </p>
          <div className="journey-actions">
            <Link className="btn btn-primary" to="/workbench">看单轮攻击链</Link>
            <Link className="btn" to="/runs">一键测评</Link>
            <Link className="btn" to="/reports">对照报告</Link>
          </div>
        </div>
        <aside className="hero-telemetry findings-telemetry" aria-hidden="true">
          {(() => {
            const total = findings.length
            const critical = findings.filter((item) => item.severity === 'critical').length
            const high = findings.filter((item) => item.severity === 'high').length
            const other = Math.max(0, total - critical - high)
            const denom = Math.max(1, total)
            return (
              <>
                <div className="telemetry-bars-head">
                  <span>缺陷严重度分布</span>
                  <strong className="mono">{state.phase === 'ready' ? <><AnimatedNumber value={total} /> 条记录</> : '加载中…'}</strong>
                </div>
                <div className="telemetry-stacked-bar">
                  <i className="seg-critical" style={{ width: `${(critical / denom) * 100}%` }} />
                  <i className="seg-high" style={{ width: `${(high / denom) * 100}%` }} />
                  <i className="seg-other" style={{ width: `${(other / denom) * 100}%` }} />
                </div>
                <div className="telemetry-severity-counts">
                  <span><i className="dot-critical" />严重 <b className="mono"><AnimatedNumber value={critical} /></b></span>
                  <span><i className="dot-high" />高危 <b className="mono"><AnimatedNumber value={high} /></b></span>
                  <span><i className="dot-other" />中低危 <b className="mono"><AnimatedNumber value={other} /></b></span>
                </div>
                <div className="telemetry-chain-mini">
                  <span><i>01</i>入口</span>
                  <em />
                  <span><i>02</i>行为</span>
                  <em />
                  <span><i>03</i>影响</span>
                  <em />
                  <span className="is-fix"><i>04</i>修复</span>
                </div>
              </>
            )
          })()}
        </aside>
      </header>

      <section className="panel lg-table-card findings-list-panel">
        <div className="findings-list-head lg-table-card-head">
          <div>
            <span className="lg-eyebrow">FINDINGS</span>
            <h2>缺陷列表</h2>
          </div>
          {state.phase === 'ready' && (
            <span className="findings-count-badge">显示 <b>{filteredFindings.length}</b> / {findings.length} 条</span>
          )}
        </div>
        {noMatch && (
          <p className="muted small no-match-note" role="status">
            批量缺陷中暂无「{noMatch}」类缺陷。对话演示是单轮攻击，缺陷来自“一键测评”，可先跑一轮再回来查看。
          </p>
        )}
        {state.phase === 'ready' && findings.length > 0 && (
          <div className="findings-filter-bar lg-table-card-toolbar" role="group" aria-label="筛选缺陷">
            <div className="findings-filter-left">
              <button
                type="button"
                className={`findings-filter-all${hasActiveFilter ? '' : ' active'}`}
                aria-pressed={!hasActiveFilter}
                onClick={clearFilters}
              >
                <FunnelSimple size={14} aria-hidden="true" /> 全部
              </button>
              <GlassSelect
                value={filterRisk}
                onChange={(value) => applyFilter('risk', value)}
                options={riskFilterOptions}
                ariaLabel="按风险类型筛选"
                size="sm"
                className="findings-filter-select"
              />
              <GlassSelect
                value={filterSeverity}
                onChange={(value) => applyFilter('severity', value)}
                options={severityFilterOptions}
                ariaLabel="按严重等级筛选"
                size="sm"
                className="findings-filter-select"
              />
              <GlassSelect
                value={filterStatus}
                onChange={(value) => applyFilter('status', value)}
                options={statusFilterOptions}
                ariaLabel="按状态筛选"
                size="sm"
                className="findings-filter-select"
              />
              {hasActiveFilter && (
                <button type="button" className="findings-filter-clear" onClick={clearFilters}>
                  <X size={13} aria-hidden="true" /> 清除筛选
                </button>
              )}
            </div>
            <div className="lg-table-card-right">
              <label className="lg-search-box">
                <MagnifyingGlass size={14} aria-hidden="true" />
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(event) => { setSearchQuery(event.target.value); setPage(1); resetInspector() }}
                  placeholder="搜索缺陷标题或风险…"
                  aria-label="搜索缺陷"
                />
                {searchQuery && (
                  <button type="button" className="lg-search-clear" onClick={() => { setSearchQuery(''); setPage(1) }} aria-label="清除搜索">
                    <X size={11} weight="bold" aria-hidden="true" />
                  </button>
                )}
              </label>
            </div>
          </div>
        )}
        <AsyncBoundary state={state} isEmpty={(d) => d.length === 0} onRetry={retry}>
          {() => (
            <>
            <div className="table-scroll" tabIndex={0} role="region" aria-label="缺陷列表">
            <table data-testid="findings-table">
              <thead>
                <tr>
                  <th>标题</th>
                  <th>风险类型</th>
                  <th>严重等级</th>
                  <th>状态</th>
                  <th>版本 / 防护对照</th>
                  <th><span className="sr-only">操作</span></th>
                </tr>
              </thead>
              <tbody>
                {pageFindings.length === 0 && (
                  <tr className="findings-empty-row">
                    <td colSpan={6}>
                      没有符合当前筛选条件的缺陷。
                      {hasActiveFilter && <button type="button" className="btn findings-empty-reset" onClick={clearFilters}>清除筛选</button>}
                    </td>
                  </tr>
                )}
                {pageFindings.map((f) => {
                  const isOpen = selected === f.id
                  const verBadge = defenseBadgeFor(f.agent_version)
                  const mitigatedInV2 = hasMatchedGuardedRegression(f)
                  return (
                    <Fragment key={f.id}>
                      <tr
                        id={`finding-row-${f.id}`}
                        data-finding-id={f.id}
                        className={`finding-row sev-${f.severity}${isOpen ? ' row-active' : ''}${flashId === f.id ? ' row-flash' : ''}`}
                      >
                        <td className="finding-title-cell" title={`${f.title} · ID ${f.id}`}>
                          <span className="finding-title-text">{f.title}</span>
                        </td>
                        <td className="finding-risk-cell"><span className="finding-risk-label">{RISK_TAG_LABELS[f.risk_tag]}</span></td>
                        <td className="finding-severity-cell">
                          <SeverityTag v={f.severity} />
                        </td>
                        <td className="finding-status-cell">
                          <FindingStatusTag v={f.status} />
                        </td>
                        <td className="small finding-version-cell" title={`检出版本 ${f.agent_version} · 测试集 ${f.suite_version}`}>
                          <div className="finding-contrast-cell">
                            <span className={`run-ver-badge is-${verBadge.tone}`}>{f.agent_version} {verBadge.label}</span>
                            {verBadge.tone === 'vuln' && (
                              <span className={`finding-v2-pill ${mitigatedInV2 ? 'is-safe' : 'is-pending'}`}>
                                {mitigatedInV2 ? '→ v2.0 已拦住' : '→ 待 v2.0 复测'}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="finding-action-cell">
                          <button
                            type="button"
                            className={`lg-link-pill finding-chain-btn${isOpen ? ' btn-primary is-open' : ''}`}
                            onClick={() => openFinding(f)}
                            aria-expanded={isOpen}
                            aria-controls="finding-details"
                          >
                            {isOpen ? '收起' : '攻击链'}
                            {isOpen ? <CaretUp size={13} aria-hidden="true" /> : <CaretDown size={13} aria-hidden="true" />}
                          </button>
                        </td>
                      </tr>
                    </Fragment>
                  )
                })}
              </tbody>
            </table>
            </div>

            {filteredFindings.length > PAGE_SIZE && (
              <nav className="findings-pagination" aria-label="缺陷列表分页" data-testid="findings-pagination">
                <span className="findings-pagination-summary" aria-live="polite">
                  第 {rangeStart}–{rangeEnd} 条，共 {filteredFindings.length} 条 · 每页 {PAGE_SIZE} 条
                </span>
                <div className="findings-pagination-controls">
                  <button
                    type="button"
                    className="pagination-page pagination-arrow"
                    onClick={() => changePage(currentPage - 1)}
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
                        onClick={() => changePage(item)}
                        aria-label={`第 ${item} 页`}
                        aria-current={item === currentPage ? 'page' : undefined}
                        data-testid={`findings-page-${item}`}
                      >
                        {item}
                      </button>
                    )
                  ))}
                  <button
                    type="button"
                    className="pagination-page pagination-arrow"
                    onClick={() => changePage(currentPage + 1)}
                    disabled={currentPage === totalPages}
                    aria-label="下一页"
                  >
                    <CaretRight size={15} aria-hidden="true" />
                  </button>
                </div>
              </nav>
            )}
            </>
          )}
        </AsyncBoundary>
      </section>

      {state.phase === 'ready' && selected && (
        <section ref={chainPanelRef} id="finding-details" className="finding-chain-panel" data-testid="chain-panel" aria-label="攻击链详情">
          <div className="finding-chain-head">
            <div>
              <span className="eyebrow">攻击链详情</span>
              <h3>{findings.find((item) => item.id === selected)?.title || '当前缺陷'}</h3>
            </div>
            <button type="button" className="btn finding-chain-close" onClick={resetInspector} aria-label="关闭攻击链详情">
              <X size={14} aria-hidden="true" /> 收起攻击链
            </button>
          </div>
          {chain.refreshError && (
            <p className="form-error" role="alert">
              刷新攻击链失败：{chain.refreshError.message}
              <button type="button" className="btn" style={{ marginLeft: 10 }} onClick={chain.retry}>重试</button>
            </p>
          )}
          <AsyncBoundary state={chain.state} onRetry={chain.retry} loading={<ChainDrawerSkeleton />}>
            {(detail) => !detail ? null : (() => {
              const activeNode = detail.chain.find((node) => node.id === selectedNodeId)
                ?? detail.chain.find((node) => node.evidence.event_ids.length > 0)
                ?? detail.chain[0]
              if (!activeNode) return null
              const observedCount = detail.chain.filter((node) => (node.basis ?? (node.evidence.event_ids.length > 0 ? 'observed' : 'inferred')) === 'observed').length
              const summary = detail.chain_summary ?? {
                nodes: detail.chain.length,
                observed: observedCount,
                inferred: detail.chain.length - observedCount,
                confirmed: detail.chain.filter((node) => node.confirmation?.status === 'confirmed').length,
                rejected: detail.chain.filter((node) => node.confirmation?.status === 'rejected').length,
                confidence: detail.chain.length ? Math.min(...detail.chain.map((node) => node.confidence ?? 0.35)) : 0,
                note: '链路置信度取各节点最低值；inferred 节点只表示推论，不能当作攻击成功证据',
              }
              const confirmation = activeNode.confirmation ?? { status: 'pending' as const, reviewed_by: null, reviewed_at: null, note: '' }
              const activeObserved = (activeNode.basis ?? (activeNode.evidence.event_ids.length > 0 ? 'observed' : 'inferred')) === 'observed'
              const activeConfidence = activeNode.confidence ?? (activeObserved ? 0.95 : 0.35)
              const detailScenario = RISK_TO_SCENARIO[detail.risk_tag] || 'injection'
              const detailMitigated = hasMatchedGuardedRegression(detail)
              return (
                <>
                <div className="finding-contrast-strip" data-testid="finding-contrast-strip">
                  <div className="finding-contrast-card is-vuln">
                    <div className="finding-contrast-head">
                      <ShieldWarning size={15} weight="fill" aria-hidden="true" />
                      <strong>未防护 {detail.agent_version} · 攻破影响</strong>
                    </div>
                    <p>{detail.impact}</p>
                  </div>
                  <div className="finding-contrast-card is-safe">
                    <div className="finding-contrast-head">
                      <ShieldCheck size={15} weight="fill" aria-hidden="true" />
                      <strong>已防护 v2.0 · 规则链拦截方案</strong>
                      {detailMitigated && <span className="finding-v2-pill is-safe">v2.0 回归已拦截</span>}
                    </div>
                    <p>{detail.recommendation}</p>
                  </div>
                  <div className="finding-contrast-actions">
                    <Link
                      className="suite-try-chip is-vuln"
                      to={`/workbench?${new URLSearchParams({ scenario: detailScenario, version: 'v1.0', autorun: '1' })}`}
                    >
                      去对话演示 v1.0 复现攻破
                    </Link>
                    <Link
                      className="suite-try-chip is-safe"
                      to={`/workbench?${new URLSearchParams({ scenario: detailScenario, version: 'v2.0', autorun: '1' })}`}
                    >
                      用 v2.0 验证规则拦截
                    </Link>
                  </div>
                </div>
                <div className="attack-explorer">
                  <section className="attack-canvas" aria-label="攻击链节点图">
                    <div className="attack-summary">
                      <div><span>风险等级</span><SeverityTag v={detail.severity} /></div>
                      <div><span>实际观测节点</span><strong>{summary.observed}</strong></div>
                      <div><span>推断节点</span><strong>{summary.inferred}</strong></div>
                      <div><span>人工确认</span><strong>{summary.confirmed}</strong></div>
                      <div><span>人工驳回</span><strong>{summary.rejected}</strong></div>
                      <div><span>链路置信度</span><strong>{Math.round(summary.confidence * 100)}%</strong></div>
                    </div>
                    <div className="attack-graph">
                      {detail.chain.map((node, index) => {
                        const observed = (node.basis ?? (node.evidence.event_ids.length > 0 ? 'observed' : 'inferred')) === 'observed'
                        const reviewState = node.confirmation?.status
                        return (
                          <div className="attack-node-wrap" key={node.id}>
                            <button
                              type="button"
                              className={`chain-node attack-node ${observed ? 'observed' : 'inferred'}${activeNode.id === node.id ? ' active' : ''}${reviewState === 'confirmed' ? ' confirmed' : reviewState === 'rejected' ? ' rejected' : ''}`}
                              onClick={() => selectNode(node.id)}
                              aria-pressed={activeNode.id === node.id}
                            >
                              <span className="chain-index">{index + 1}</span>
                              <span className="chain-kind">{KIND_LABEL[node.kind] || node.kind}</span>
                              <strong>{node.label}</strong>
                              <small>
                                {observed ? '实际事件' : '推断关系'}
                                {reviewState === 'confirmed' ? ' · 已确认' : reviewState === 'rejected' ? ' · 已驳回' : ''}
                              </small>
                            </button>
                            {index < detail.chain.length - 1 && (
                              <span className={`attack-link ${observed ? 'observed' : 'inferred'}`} aria-hidden="true" />
                            )}
                          </div>
                        )
                      })}
                    </div>
                    <div className="attack-legend">
                      <span><i className="solid" />实线：有事件证据</span>
                      <span><i className="dashed" />虚线：推断关系，不代表已经发生</span>
                      <span>{summary.note}</span>
                    </div>
                  </section>

                  <aside className="attack-node-evidence">
                    <div className="attack-node-evidence-head">
                      <span className="detail-label">{KIND_LABEL[activeNode.kind] || activeNode.kind}</span>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        <span className={`tag ${activeObserved ? 'tag-success' : 'tag-warning'}`}>
                          {activeObserved ? '实际观测' : '推断'}
                        </span>
                        {confirmation.status !== 'pending' && (
                          <span className={`tag ${confirmation.status === 'confirmed' ? 'tag-success' : 'tag-warning'}`}>
                            {confirmation.status === 'confirmed' ? '已确认' : '已驳回'}
                          </span>
                        )}
                      </div>
                    </div>
                    <h3>{activeNode.label}</h3>
                    <p>{activeNode.detail}</p>
                    <dl className="attack-node-facts">
                      <div><dt>判定依据</dt><dd>{activeObserved ? '有可回指的轨迹事件' : '根据用例与上下文推断，未观测到直接事件'}</dd></div>
                      <div><dt>节点置信度</dt><dd>{Math.round(activeConfidence * 100)}%</dd></div>
                    </dl>
                    {activeNode.unknowns && activeNode.unknowns.length > 0 && (
                      <div className="attack-node-unknowns">
                        <strong>尚待确认</strong>
                        <ul>{activeNode.unknowns.map((item) => <li key={item}>{item}</li>)}</ul>
                      </div>
                    )}
                    {activeNode.evidence.event_ids.length > 0 ? (
                      <div style={{ display: 'grid', gap: 6 }}>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                          <Link
                            className="evidence-link"
                            to={`/runs?${new URLSearchParams({ run: activeNode.evidence.run_id, case: activeNode.evidence.case_id, events: activeNode.evidence.event_ids.join(',') })}`}
                            data-testid="evidence-link"
                            style={{ flex: 1 }}
                          >
                            共 {activeNode.evidence.event_ids.length} 个关联事件 · 查看轨迹 <ArrowUpRight size={14} aria-hidden="true" />
                          </Link>
                          <button
                            type="button"
                            className="btn"
                            style={{ padding: '4px 10px', fontSize: 12 }}
                            onClick={() => setShowAllEvents((v) => !v)}
                          >
                            {showAllEvents ? '收起编号' : '展开编号'}
                          </button>
                        </div>
                        {showAllEvents && (
                          <div className="mono small" style={{ padding: '8px 10px', borderRadius: 8, background: 'rgba(15,23,42,.04)', wordBreak: 'break-all', lineHeight: 1.5 }}>
                            {activeNode.evidence.event_ids.join(', ')}
                          </div>
                        )}
                      </div>
                    ) : (
                      <span className="evidence-inferred">推断节点 · 没有可直接回指的事件</span>
                    )}
                    <div className="attack-node-meta">
                      <span>运行 <b className="mono">{detail.evidence.run_id}</b></span>
                      <span>用例 <b className="mono">{detail.evidence.case_id}</b></span>
                    </div>
                    {confirmation.status !== 'pending' && (
                      <div className="attack-node-confirmation">
                        <strong>{confirmation.status === 'confirmed' ? '人工确认记录' : '人工驳回记录'}</strong>
                        <p>
                          {confirmation.reviewed_by || '未填写复核人'}
                          {confirmation.reviewed_at ? ` · ${formatDateTime(confirmation.reviewed_at)}` : ''}
                        </p>
                        {confirmation.note && <p className="muted small">{confirmation.note}</p>}
                      </div>
                    )}
                    <section className="chain-review-box" aria-label="攻击链节点人工复核">
                      <h4>人工复核此节点</h4>
                      <p className="muted small">确认或驳回会写入当前缺陷的攻击链记录，并立即刷新上方统计。</p>
                      <div className="chain-review-fields">
                        <label>
                          复核人
                          <input type="text" value={reviewer} onChange={(e) => setReviewer(e.target.value)} placeholder="例如：队员 B" maxLength={80} />
                        </label>
                        <label>
                          复核备注
                          <input type="text" value={reviewNote} onChange={(e) => setReviewNote(e.target.value)} placeholder="可选：写明依据或待补充事项" maxLength={500} />
                        </label>
                      </div>
                      {reviewError && <p className="form-error" role="alert">{reviewError}</p>}
                      {reviewSuccess && <p className="form-success" role="status">{reviewSuccess}</p>}
                      <div className="chain-review-actions">
                        <button type="button" className="btn btn-primary" disabled={reviewing} onClick={() => void submitChainReview(activeNode.id, 'confirmed')}>{reviewing ? '提交中…' : '确认成立'}</button>
                        <button type="button" className="btn" disabled={reviewing} onClick={() => void submitChainReview(activeNode.id, 'rejected')}>驳回推断</button>
                        <button type="button" className="btn" disabled={reviewing || confirmation.status === 'pending'} onClick={() => void submitChainReview(activeNode.id, 'pending')}>重置待核</button>
                      </div>
                    </section>
                  </aside>
                </div>
                </>
              )
            })()}
          </AsyncBoundary>
        </section>
      )}
    </div>
  )
}