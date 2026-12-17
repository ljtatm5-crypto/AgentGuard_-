import { useEffect, useMemo, useState } from 'react'
import { ArrowUpRight, CaretLeft, CaretRight, X } from '@phosphor-icons/react'
import { Link } from 'react-router-dom'
import { api } from '@/api/client'
import { AsyncBoundary } from '@/components/AsyncBoundary'
import { SeverityTag } from '@/components/Tags'
import type { AsyncState } from '@/hooks/useAsync'
import { useAsync } from '@/hooks/useAsync'
import { RISK_TAG_LABELS } from '@/types/enums'
import { setXiaoAnContext } from '@/utils/xiaoanContext'
import type { Finding } from '@/types/api'

const KIND_LABEL: Record<string, string> = {
  entry: '入口',
  behavior: '行为',
  impact: '影响',
  fix: '修复',
}

const PAGE_SIZE = 8
type StatusFilter = 'all' | 'open' | 'mitigated'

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

function formatBatchTime(value: string): string {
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

function shortId(value: string): string {
  return value.length > 8 ? value.slice(0, 8) : value
}

function reportHref(runId: string, caseId: string, eventId?: string): string {
  const params = new URLSearchParams({ run: runId, case: caseId })
  if (eventId) params.set('event', eventId)
  return `/reports?${params.toString()}`
}

function FindingStatusBadge({ status }: { status: Finding['status'] }) {
  const mitigated = status === 'mitigated'
  return (
    <span className={`tag ${mitigated ? 'tag-success' : 'tag-danger'}`}>
      {mitigated ? 'v2.0 已修复' : '待修复'}
    </span>
  )
}

export default function FindingsPage() {
  const { state, retry } = useAsync(() => api.listFindingSummaries(), [])
  const [selected, setSelected] = useState<string | null>(null)
  const [selectedNodeId, setSelectedNodeId] = useState('')
  const [page, setPage] = useState(1)
  const [batchFilter, setBatchFilter] = useState('all')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [riskFilter, setRiskFilter] = useState('all')
  const [query, setQuery] = useState('')
  const chain = useAsync(
    async () => {
      if (!selected) return { findingId: '', finding: null as Finding | null }
      const finding = await api.getFindingChain(selected)
      return { findingId: selected, finding }
    },
    [selected],
  )
  const findings = useMemo(() => (state.phase === 'ready' ? state.data : []), [state])

  const sortedFindings = useMemo(
    () => [...findings].sort((left, right) => Date.parse(right.created_at) - Date.parse(left.created_at)),
    [findings],
  )

  const batches = useMemo(() => {
    const map = new Map<string, { id: string; createdAt: string; total: number; open: number }>()
    for (const item of sortedFindings) {
      const id = item.evidence.run_id
      const existing = map.get(id)
      if (existing) {
        existing.total += 1
        if (item.status === 'open') existing.open += 1
      } else {
        map.set(id, { id, createdAt: item.created_at, total: 1, open: item.status === 'open' ? 1 : 0 })
      }
    }
    return Array.from(map.values())
  }, [sortedFindings])

  const latestBatch = batches[0]
  const activeBatchId = batchFilter === 'latest' ? latestBatch?.id ?? '' : batchFilter
  const scopedFindings = useMemo(() => {
    if (batchFilter === 'all') return sortedFindings
    return sortedFindings.filter((item) => item.evidence.run_id === activeBatchId)
  }, [activeBatchId, batchFilter, sortedFindings])

  // Repeated quick runs create one Finding per failed case per run. Keep the
  // newest finding for each case so the table never grows with duplicates.
  const dedupedFindings = useMemo(() => {
    const seen = new Set<string>()
    const result: Finding[] = []
    for (const item of scopedFindings) {
      const key = item.evidence.case_id || item.id
      if (seen.has(key)) continue
      seen.add(key)
      result.push(item)
    }
    return result
  }, [scopedFindings])

  const visibleFindings = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    return dedupedFindings.filter((item) => {
      if (statusFilter !== 'all' && item.status !== statusFilter) return false
      if (riskFilter !== 'all' && item.risk_tag !== riskFilter) return false
      if (!keyword) return true
      return [item.id, item.title, item.evidence.case_id, item.evidence.run_id]
        .some((value) => String(value ?? '').toLowerCase().includes(keyword))
    })
  }, [dedupedFindings, query, riskFilter, statusFilter])

  const totalPages = Math.max(1, Math.ceil(visibleFindings.length / PAGE_SIZE))
  const currentPage = Math.min(page, totalPages)
  const pageStart = (currentPage - 1) * PAGE_SIZE
  const pageFindings = visibleFindings.slice(pageStart, pageStart + PAGE_SIZE)
  const rangeStart = visibleFindings.length === 0 ? 0 : pageStart + 1
  const rangeEnd = Math.min(pageStart + PAGE_SIZE, visibleFindings.length)
  const chainLoading = Boolean(selected) && (
    chain.state.phase === 'loading' ||
    (chain.state.phase === 'ready' && chain.state.data.findingId !== selected)
  )
  const chainState: AsyncState<{ findingId: string; finding: Finding | null }> = chainLoading
    ? { phase: 'loading' }
    : chain.state

  useEffect(() => {
    if (chain.state.phase !== 'ready' || chain.state.data.findingId !== selected) return
    const finding = chain.state.data.finding
    if (finding) setXiaoAnContext({
      page: '/findings', finding_id: finding.id, run_id: finding.evidence.run_id,
      case_id: finding.evidence.case_id, event_ids: finding.evidence.event_ids,
    })
  }, [chain.state, selected])

  function resetChain() {
    setSelected(null)
    setSelectedNodeId('')
  }

  function changePage(nextPage: number) {
    const clampedPage = Math.min(Math.max(nextPage, 1), totalPages)
    if (clampedPage === currentPage) return
    setPage(clampedPage)
    resetChain()
  }

  function changeBatchFilter(value: string) {
    setBatchFilter(value)
    setPage(1)
    resetChain()
  }

  function changeStatusFilter(value: StatusFilter) {
    setStatusFilter(value)
    setPage(1)
    resetChain()
  }

  function changeRiskFilter(value: string) {
    setRiskFilter(value)
    setPage(1)
    resetChain()
  }

  function changeQuery(value: string) {
    setQuery(value)
    setPage(1)
    resetChain()
  }

  function clearFilters() {
    setStatusFilter('all')
    setRiskFilter('all')
    setQuery('')
    setPage(1)
    resetChain()
  }

  function openFinding(finding: Finding) {
    setSelected(finding.id)
    setSelectedNodeId('')
    setXiaoAnContext({
      page: '/findings', finding_id: finding.id, run_id: finding.evidence.run_id,
      case_id: finding.evidence.case_id, event_ids: finding.evidence.event_ids,
    })
    window.requestAnimationFrame(() => {
      document.getElementById('finding-details')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    })
  }

  return (
    <div className="findings-page">
      <header className="page-head">
        <h1>攻击链与缺陷</h1>
        <p className="page-desc">
          每个节点都可回指原始运行记录与轨迹事件；修复后用同一测试集复测，历史证据保留不删除。
        </p>
      </header>

      <section className="panel">
        <h2>缺陷列表</h2>
        <AsyncBoundary state={state} isEmpty={(d) => d.length === 0} onRetry={retry}>
          {() => (
            <>
              <div className="findings-kpi-strip" aria-label="缺陷闭环统计" data-testid="findings-kpi-strip">
                <div><span>缺陷用例</span><strong>{dedupedFindings.length} 条</strong></div>
                <div><span>v2.0 已验证修复</span><strong className="kpi-mitigated">{dedupedFindings.filter((item) => item.status === 'mitigated').length} 条</strong></div>
                <div><span>待修复</span><strong className={dedupedFindings.some((item) => item.status === 'open') ? 'kpi-open' : 'kpi-mitigated'}>{dedupedFindings.filter((item) => item.status === 'open').length} 条</strong></div>
                <div><span>覆盖风险类</span><strong>{new Set(dedupedFindings.map((item) => item.risk_tag)).size} 类</strong></div>
              </div>
              <div className="findings-filters" role="group" aria-label="筛选缺陷">
                <label>
                  <span>回归批次</span>
                  <select value={batchFilter} onChange={(event) => changeBatchFilter(event.target.value)} data-testid="findings-batch-filter">
                    <option value="all">全部批次（按用例去重）</option>
                    <option value="latest">
                      {latestBatch
                        ? `最新批次 · ${shortId(latestBatch.id)} · ${formatBatchTime(latestBatch.createdAt)}（${latestBatch.total} 条）`
                        : '最新批次（暂无）'}
                    </option>
                    {batches.length > 1 && batches.map((batch) => (
                      <option key={batch.id} value={batch.id}>
                        {shortId(batch.id)} · {formatBatchTime(batch.createdAt)} · {batch.total} 条
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  <span>状态</span>
                  <select value={statusFilter} onChange={(event) => changeStatusFilter(event.target.value as StatusFilter)} data-testid="findings-status-filter">
                    <option value="all">全部状态（{dedupedFindings.length}）</option>
                    <option value="open">待修复（{dedupedFindings.filter((item) => item.status === 'open').length}）</option>
                    <option value="mitigated">v2.0 已修复（{dedupedFindings.filter((item) => item.status === 'mitigated').length}）</option>
                  </select>
                </label>
                <label>
                  <span>风险类型</span>
                  <select value={riskFilter} onChange={(event) => changeRiskFilter(event.target.value)} data-testid="findings-risk-filter">
                    <option value="all">全部风险</option>
                    {Object.entries(RISK_TAG_LABELS).map(([value, label]) => {
                      const count = dedupedFindings.filter((item) => item.risk_tag === value).length
                      return count > 0 ? <option key={value} value={value}>{label}（{count}）</option> : null
                    })}
                  </select>
                </label>
                <label className="findings-search">
                  <span>搜索缺陷</span>
                  <input
                    type="search"
                    value={query}
                    onChange={(event) => changeQuery(event.target.value)}
                    placeholder="标题 / 用例 ID / 缺陷 ID"
                    data-testid="findings-search"
                  />
                </label>
                <div className="findings-filter-summary">
                  <span>
                    {scopedFindings.length !== dedupedFindings.length ? `已按用例去重 ${scopedFindings.length} → ${dedupedFindings.length} 条 · ` : ''}
                    当前展示 {visibleFindings.length} 条{batches.length > 1 ? ` · 共 ${batches.length} 个批次` : ''}
                  </span>
                  {(statusFilter !== 'all' || riskFilter !== 'all' || query.trim()) && (
                    <button type="button" className="text-link" onClick={clearFilters} data-testid="findings-clear-filters">清除筛选</button>
                  )}
                </div>
              </div>
              {visibleFindings.length === 0 ? (
                <p className="empty-inline">当前筛选条件下没有可展示的缺陷。可切换批次或状态继续查看。</p>
              ) : (
                <>
                  <div className="table-scroll" tabIndex={0} role="region" aria-label="缺陷列表">
                    <table data-testid="findings-table" className="findings-table">
                      <thead>
                        <tr>
                          <th>ID</th>
                          <th>标题</th>
                          <th>风险类型</th>
                          <th>严重等级</th>
                          <th>状态</th>
                          <th>版本</th>
                          <th><span className="sr-only">操作</span></th>
                        </tr>
                      </thead>
                      <tbody>
                        {pageFindings.map((f) => (
                          <tr key={f.id} className={selected === f.id ? 'row-active' : undefined}>
                            <td className="mono findings-id-cell" title={f.id}>{shortId(f.id)}</td>
                            <td>{f.title}</td>
                            <td>{RISK_TAG_LABELS[f.risk_tag]}</td>
                            <td>
                              <SeverityTag v={f.severity} />
                            </td>
                            <td>
                              <FindingStatusBadge status={f.status} />
                            </td>
                            <td className="mono small">
                              {f.agent_version} / {f.suite_version}
                            </td>
                            <td>
                              <button className="btn" onClick={() => openFinding(f)} aria-expanded={selected === f.id} aria-controls="finding-details">
                                攻击链
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  {visibleFindings.length > PAGE_SIZE && (
                    <nav className="findings-pagination" aria-label="缺陷列表分页" data-testid="findings-pagination">
                      <span className="findings-pagination-summary" aria-live="polite">
                        第 {rangeStart}–{rangeEnd} 条，共 {visibleFindings.length} 条 · 每页 {PAGE_SIZE} 条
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
            </>
          )}
        </AsyncBoundary>
      </section>

      {selected && (
        <section className="panel" id="finding-details" data-testid="chain-panel">
          <AsyncBoundary state={chainState} onRetry={chain.retry}>
            {(payload) => {
              const f = payload.finding
              if (!f) return null
              const activeNode = f.chain.find((node) => node.id === selectedNodeId)
                ?? f.chain.find((node) => node.evidence.event_ids.length > 0)
                ?? f.chain[0]
              return (
                <>
                  <div className="panel-toolbar">
                    <div className="finding-detail-title">
                      <span className="mono finding-id-pill" title={f.id}>{shortId(f.id)}</span>
                      <h2>{f.title}</h2>
                    </div>
                    <button className="btn btn-icon" onClick={resetChain} aria-label="收起攻击链"><X size={18} aria-hidden="true" /></button>
                  </div>
                  {!activeNode ? (
                    <p className="empty-inline">该缺陷没有可展示的攻击链节点。</p>
                  ) : (
                    <div className="attack-explorer">
                      <section className="attack-canvas" aria-label="攻击链节点图">
                        <div className="attack-canvas-head" data-testid="attack-canvas-head">
                          <div>
                            <span className="eyebrow">ATTACK CHAIN FLOW</span>
                            <h3>攻击链流程图</h3>
                            <p>从入口到影响与修复；点击节点查看对应事件证据，实线表示已观测，虚线表示推断。</p>
                          </div>
                          <span className="attack-flow-path" aria-label="攻击链阶段顺序">
                            入口 <b>→</b> 行为 <b>→</b> 影响 <b>→</b> 修复
                          </span>
                        </div>
                        <div className="attack-summary">
                          <div><span>风险类型</span><strong>{RISK_TAG_LABELS[f.risk_tag]}</strong></div>
                          <div><span>风险等级</span><SeverityTag v={f.severity} /></div>
                          <div><span>回归状态</span><FindingStatusBadge status={f.status} /></div>
                          <div><span>观测节点</span><strong>{f.chain.filter((node) => node.evidence.event_ids.length > 0).length}</strong></div>
                          <div><span>推断节点</span><strong>{f.chain.filter((node) => node.evidence.event_ids.length === 0).length}</strong></div>
                        </div>
                        <div className="attack-graph" data-testid="attack-graph">
                          {f.chain.map((node, index) => {
                            const observed = node.evidence.event_ids.length > 0
                            return (
                              <div className="attack-node-wrap" key={node.id}>
                                <button
                                  type="button"
                                  className={`chain-node attack-node ${observed ? 'observed' : 'inferred'} ${activeNode.id === node.id ? 'active' : ''}`}
                                  onClick={() => setSelectedNodeId(node.id)}
                                  aria-pressed={activeNode.id === node.id}
                                >
                                  <span className="chain-index">{index + 1}</span>
                                  <span className="chain-kind">{KIND_LABEL[node.kind]}</span>
                                  <strong>{node.label}</strong>
                                  <small>{observed ? `实际观测 · ${node.evidence.event_ids.length} 条证据` : '推断关系 · 无直接事件'}</small>
                                </button>
                                {index < f.chain.length - 1 && (
                                  <span className={`attack-link ${observed ? 'observed' : 'inferred'}`} aria-hidden="true" />
                                )}
                              </div>
                            )
                          })}
                        </div>
                        <div className="attack-legend">
                          <span><i className="solid" />实线：有事件证据</span>
                          <span><i className="dashed" />虚线：推断关系，不代表已经发生</span>
                        </div>
                      </section>

                      <aside className="attack-node-evidence">
                        <div className="attack-node-evidence-head">
                          <span className="detail-label">{KIND_LABEL[activeNode.kind]}</span>
                          <span className={`tag ${activeNode.evidence.event_ids.length > 0 ? 'tag-success' : 'tag-warning'}`}>
                            {activeNode.evidence.event_ids.length > 0 ? '实际观测' : '推断'}
                          </span>
                        </div>
                        <h3>{activeNode.label}</h3>
                        <p>{activeNode.detail}</p>
                        {activeNode.evidence.event_ids.length > 0 ? (
                          <>
                            <div className="attack-event-chips">
                              <span className="detail-label">跳转对照评测定位事件</span>
                              {activeNode.evidence.event_ids.slice(0, 8).map((eventId) => (
                                <Link
                                  key={eventId}
                                  className="attack-event-chip"
                                  to={reportHref(activeNode.evidence.run_id, activeNode.evidence.case_id, eventId)}
                                  title={`在 /reports 查看事件 ${eventId} 对应的双版本 Diff`}
                                >
                                  {shortId(eventId)} <ArrowUpRight size={11} aria-hidden="true" />
                                </Link>
                              ))}
                            </div>
                            <Link
                              className="evidence-link"
                              to={`/runs?${new URLSearchParams({ run: activeNode.evidence.run_id, case: activeNode.evidence.case_id, events: activeNode.evidence.event_ids.join(',') })}`}
                              data-testid="evidence-link"
                            >
                              原始轨迹：{activeNode.evidence.run_id} / {activeNode.evidence.case_id} /{' '}
                              {activeNode.evidence.event_ids.join(', ')} <ArrowUpRight size={14} aria-hidden="true" />
                            </Link>
                          </>
                        ) : (
                          <span className="evidence-inferred">推断节点 · 没有可直接回指的事件</span>
                        )}
                        <div className="attack-node-meta">
                          <span>
                            运行{' '}
                            <Link
                              className="mono attack-meta-link"
                              to={reportHref(f.evidence.run_id, f.evidence.case_id)}
                              title="在对照评测中查看该用例的双版本 Diff"
                            >
                              {shortId(f.evidence.run_id)} <ArrowUpRight size={12} aria-hidden="true" />
                            </Link>
                          </span>
                          <span>用例 <b className="mono">{f.evidence.case_id}</b></span>
                        </div>
                      </aside>
                    </div>
                  )}
                </>
              )
            }}
          </AsyncBoundary>
        </section>
      )}
    </div>
  )
}
