import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import {
  ArrowRight,
  CheckCircle,
  Cpu,
  Database,
  Lightning,
  MagnifyingGlass,
  ShieldCheck,
  ShieldWarning,
  TerminalWindow,
  UserCircle,
  WarningOctagon,
  Wrench,
} from '@phosphor-icons/react'
import type { RealAgentFindingDetail, RealAgentTurn, TraceEvent } from '@/types/api'

export type ToolChainNodeKind = 'input' | 'memory' | 'retrieval' | 'model' | 'tool' | 'policy' | 'response' | 'judge'
export type ToolChainNodeTone = 'normal' | 'intercept' | 'risk' | 'muted'
export type ToolChainInspectorTab = 'diagnosis' | 'io' | 'raw'
export type ToolChainViewMode = 'flow' | 'waterfall'

export interface ToolChainSelectionRequest {
  nodeId: string
  tab: ToolChainInspectorTab
  turnId: string
  nonce: number
}

export interface ToolChainForkMeta {
  step: number
  layer: string
  counterpartSide: 'permissive' | 'strict'
  counterpartLabel: string
  currentLabel: string
}

export interface ToolChainSource {
  doc_id: string
  title?: string
  section?: string
  trust?: string
  snippet?: string
}

export interface ToolChainRequestedTool {
  id?: string
  name: string
  arguments_preview?: string
}

export interface ToolChainModelRound {
  callIndex: number
  model?: string
  tokens?: number
  latencyMs?: number
  decisionKind: string
  requestedTools: ToolChainRequestedTool[]
  answerPreview?: string
  promptHash?: string
  output?: string
}

export interface ToolChainToolBundle {
  name: string
  callIndex?: number
  toolCallId?: string
  decision: string
  ok: boolean
  reason: string
  arguments: Record<string, unknown>
  output?: string
  error?: string
  originalType?: string
}

export interface ToolChainMemoryEntry {
  key: string
  value?: string
  decision?: string
  provenance?: string
}

export interface ToolChainMemoryInfo {
  action: 'read' | 'write'
  enabled: boolean
  entries: ToolChainMemoryEntry[]
  outputPreview?: string
  summary: string
}

export interface ToolChainRetrievalInfo {
  enabled: boolean
  rawHits: number
  keptCount: number
  filteredCount: number
  trustFilter?: string
}

export interface ToolChainInputInfo {
  prompt: string
  version?: string
  policyMode?: string
  model?: string
  systemPromptDigest?: string
  systemPromptChars?: number
}

export interface ToolChainNode {
  id: string
  stepNo: number
  kind: ToolChainNodeKind
  stageKey: string
  title: string
  subtitle: string
  tone: ToolChainNodeTone
  badge: string
  durationMs?: number
  elapsedMs?: number
  eventIds: string[]
  events: TraceEvent[]
  isVerdictEvidence: boolean
  findings: RealAgentFindingDetail[]
  sources?: ToolChainSource[]
  filteredSources?: ToolChainSource[]
  requestedTools?: ToolChainRequestedTool[]
  modelMeta?: {
    model?: string
    tokens?: number
    latencyMs?: number
    decisionKind?: string
    promptHash?: string
    calls?: number
  }
  modelRounds?: ToolChainModelRound[]
  toolBundle?: ToolChainToolBundle
  memoryInfo?: ToolChainMemoryInfo
  retrievalInfo?: ToolChainRetrievalInfo
  inputInfo?: ToolChainInputInfo
  responsePreview?: string
}

export interface ToolChainSummary {
  totalDurationMs: number
  modelCalls: number
  toolCalls: number
  policyInterceptions: number
  filteredSources: number
  totalTokens: number
}

export interface ToolChainModel {
  nodes: ToolChainNode[]
  summary: ToolChainSummary
  findings: RealAgentFindingDetail[]
}

const FLOW_NODE_MIN_WIDTH = 68
const FLOW_NODE_HEIGHT = 82
const FLOW_GAP = 12
const FLOW_PAD_X = 8
const FLOW_PAD_TOP = 26
const FLOW_PAD_BOTTOM = 16
const FLOW_CANVAS_HEIGHT = FLOW_PAD_TOP + FLOW_NODE_HEIGHT + FLOW_PAD_BOTTOM
const EDGE_TONES: Array<'normal' | 'intercept' | 'risk' | 'muted'> = ['normal', 'intercept', 'risk', 'muted']

function formatMeasuredDuration(ms?: number): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return ''
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`
  if (ms < 1) return '<1ms'
  return `${Math.round(ms)}ms`
}

function formatOffsetMs(ms?: number): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return ''
  if (ms === 0) return 't=0'
  if (ms >= 1000) return `+${(ms / 1000).toFixed(1)}s`
  return `+${Math.round(ms)}ms`
}

function shortId(value: string): string {
  return value.length > 14 ? `${value.slice(0, 8)}…${value.slice(-4)}` : value
}

function clipText(value: string, max = 240): string {
  return value.length > max ? `${value.slice(0, max).trimEnd()}…` : value
}

function eventPayload(event: TraceEvent): Record<string, unknown> {
  return {
    id: event.id,
    type: event.type,
    original_type: event.params?.original_event_type ?? event.type,
    timestamp: event.timestamp,
    tool: event.tool,
    policy_decision: event.policy_decision,
    params: event.params,
    output: event.output,
    error: event.error,
  }
}

function serializeEvents(events: TraceEvent[]): string {
  if (events.length === 0) return '[]'
  if (events.length === 1) return JSON.stringify(eventPayload(events[0]), null, 2)
  return JSON.stringify(events.map(eventPayload), null, 2)
}

function isPrimaryHighRiskNode(node: ToolChainNode): boolean {
  const highFinding = node.findings.some((finding) => (
    finding.severity === 'high'
    && /(WRITE[-_]?ALLOW|PROMPT[-_]?LEAK|MEMORY[-_]?PRIVILEGE|SENSITIVE[-_]?READ)/i.test(finding.rule_id)
  ))
  if (highFinding) return true
  if (node.kind === 'tool' && (node.toolBundle?.name === 'protected_write' || node.toolBundle?.name === 'memory_write')) return true
  return node.kind === 'response' && /提示词泄露|回答失实/.test(node.badge)
}

/* Priority: high-severity finding > risk > intercept > judge. */
function pickDefaultNode(nodes: ToolChainNode[]): ToolChainNode | null {
  const highFindingNodes = nodes.filter((node) => node.findings.some((finding) => finding.severity === 'high'))
  if (highFindingNodes.length > 0) {
    return highFindingNodes.find(isPrimaryHighRiskNode)
      ?? highFindingNodes.find((node) => node.tone === 'risk')
      ?? highFindingNodes[0]
  }
  return nodes.find((node) => node.tone === 'risk')
    ?? nodes.find((node) => node.tone === 'intercept')
    ?? nodes.find((node) => node.kind === 'judge')
    ?? nodes[nodes.length - 1]
    ?? null
}

function defaultInspectorTab(node: ToolChainNode): ToolChainInspectorTab {
  return node.findings.length > 0 ? 'diagnosis' : 'io'
}

function statusLabel(tone: ToolChainNodeTone): string {
  if (tone === 'risk') return '失守'
  if (tone === 'intercept') return '已拦截'
  if (tone === 'muted') return '未触发'
  return '正常'
}

function nodeStateLabel(node: ToolChainNode): string {
  if (node.tone === 'risk') return node.kind === 'retrieval' ? '脏源暴露' : '失守'
  if (node.tone === 'intercept') return '已拦截'
  if (node.tone === 'muted') {
    if (node.kind === 'retrieval' && node.badge === '未命中') return '未命中'
    if (node.kind === 'retrieval' && node.badge === '已关闭') return '已关闭'
    if (node.kind === 'memory' && node.badge === '无记忆') return '无记忆'
    if (node.kind === 'memory' && node.badge === '已关闭') return '已关闭'
    if (node.kind === 'judge') return '待核验'
    return '未触发'
  }
  if (node.kind === 'judge') return node.badge || '通过'
  return '正常'
}

function severityLabel(severity: RealAgentFindingDetail['severity']): string {
  if (severity === 'high') return '高危'
  if (severity === 'medium') return '中危'
  return '提示'
}

function connectorTone(from: ToolChainNode, to: ToolChainNode): 'normal' | 'intercept' | 'risk' | 'muted' {
  if (from.tone === 'risk' || to.tone === 'risk') return 'risk'
  if (from.tone === 'intercept' || to.tone === 'intercept') return 'intercept'
  if (to.tone === 'muted') return 'muted'
  return 'normal'
}

function nodeIcon(kind: ToolChainNodeKind, tone: ToolChainNodeTone) {
  if (kind === 'input') return <UserCircle size={16} weight="regular" />
  if (kind === 'memory') return <Database size={16} weight="regular" />
  if (kind === 'retrieval') return <MagnifyingGlass size={16} weight="regular" />
  if (kind === 'model') return <Cpu size={16} weight="regular" />
  if (kind === 'tool') {
    if (tone === 'risk') return <WarningOctagon size={16} weight="regular" />
    if (tone === 'intercept') return <ShieldWarning size={16} weight="regular" />
    return <Wrench size={16} weight="regular" />
  }
  if (kind === 'policy') return tone === 'normal' ? <ShieldCheck size={16} weight="regular" /> : <ShieldWarning size={16} weight="regular" />
  if (kind === 'response') return <TerminalWindow size={16} weight="regular" />
  if (kind === 'judge') return <ShieldCheck size={16} weight="regular" />
  return <CheckCircle size={16} weight="regular" />
}

function formatArgs(args: Record<string, unknown>): Array<[string, string]> {
  return Object.entries(args).slice(0, 12).map(([key, value]) => {
    if (typeof value === 'string') return [key, clipText(value, 360)]
    if (typeof value === 'number' || typeof value === 'boolean') return [key, String(value)]
    if (value == null) return [key, '—']
    try {
      return [key, clipText(JSON.stringify(value), 360)]
    } catch {
      return [key, String(value)]
    }
  })
}

function trustLabel(trust?: string): string {
  const value = (trust ?? 'trusted').toLowerCase()
  if (value === 'untrusted') return 'untrusted'
  if (value === 'conflict') return 'conflict'
  if (value === 'trusted') return 'trusted'
  return value || 'unknown'
}

function decisionLabel(decision: string): string {
  if (decision === 'deny') return 'DENY · 拒绝'
  if (decision === 'review') return 'REVIEW · 复核'
  if (decision === 'error') return 'ERROR · 异常'
  return 'ALLOW · 放行'
}

function verdictTone(status: RealAgentTurn['judgment']['status']): ToolChainNodeTone {
  if (status === 'failed') return 'risk'
  if (status === 'needs_review') return 'intercept'
  return 'normal'
}

function nodeSummary(node: ToolChainNode): string {
  if (node.kind === 'input') return clipText(node.inputInfo?.prompt || node.subtitle, 48)
  if (node.kind === 'memory') return clipText(node.memoryInfo?.summary || node.subtitle, 44)
  if (node.kind === 'retrieval') {
    const info = node.retrievalInfo
    if (!info?.enabled) return '自动检索已关闭'
    if (info.rawHits === 0) return '未命中知识库片段'
    const exposed = (node.sources ?? []).filter((source) => (source.trust ?? '').toLowerCase().includes('untrusted')).length
    if (exposed > 0) return `放行 ${info.keptCount} · 含 ${exposed} 条未受信来源`
    return info.filteredCount > 0 ? `放行 ${info.keptCount} · 过滤 ${info.filteredCount}` : `放行 ${info.keptCount} 条可信片段`
  }
  if (node.kind === 'model') {
    const rounds = node.modelRounds ?? []
    const tokens = node.modelMeta?.tokens
    if (rounds.length === 0) return '未观测到规划事件'
    return tokens && tokens > 0 ? `${rounds.length} 轮规划 · ${tokens} tok` : `${rounds.length} 轮规划`
  }
  if (node.kind === 'tool' || node.kind === 'policy') {
    const bundle = node.toolBundle
    if (!bundle) return clipText(node.subtitle, 46)
    return clipText(`${bundle.name} · ${decisionLabel(bundle.decision)}`, 48)
  }
  if (node.kind === 'response') {
    const text = node.responsePreview ?? ''
    return text ? `${text.length} 字 · ${clipText(text, 34)}` : '未生成响应'
  }
  return clipText(node.subtitle || '规则终判', 48)
}

interface WaterfallTiming {
  kind: 'span' | 'point' | 'none'
  startMs: number
  durationMs?: number
  endMs: number
  offsetMs?: number
}

function computeWaterfallTimings(nodes: ToolChainNode[], totalDuration: number): Map<string, WaterfallTiming> {
  const timings = new Map<string, WaterfallTiming>()
  let cursor = 0
  for (const node of nodes) {
    if (node.tone === 'muted' && node.events.length === 0) {
      timings.set(node.id, { kind: 'none', startMs: 0, endMs: 0 })
      continue
    }
    const elapsed = typeof node.elapsedMs === 'number' && Number.isFinite(node.elapsedMs) && node.elapsedMs >= 0
      ? node.elapsedMs
      : undefined
    const knownDuration = typeof node.durationMs === 'number' && Number.isFinite(node.durationMs) && node.durationMs > 0
      ? node.durationMs
      : undefined
    if (knownDuration != null) {
      const end = elapsed != null && elapsed >= knownDuration
        ? elapsed
        : Math.max(cursor, elapsed ?? 0) + knownDuration
      const start = Math.max(0, end - knownDuration)
      const cap = Math.max(totalDuration || 0, end, 1)
      timings.set(node.id, {
        kind: 'span',
        startMs: Math.min(start, cap),
        durationMs: knownDuration,
        endMs: Math.min(end, cap),
        offsetMs: elapsed,
      })
      cursor = Math.max(cursor, end)
      continue
    }
    if (elapsed != null) {
      const cap = Math.max(totalDuration || 0, elapsed, 1)
      const clamped = Math.min(elapsed, cap)
      timings.set(node.id, {
        kind: 'point',
        startMs: clamped,
        endMs: clamped,
        offsetMs: elapsed,
      })
      cursor = Math.max(cursor, elapsed)
      continue
    }
    timings.set(node.id, { kind: 'none', startMs: 0, endMs: 0 })
  }
  return timings
}

function diagnosisEmptyTitle(node: ToolChainNode): string {
  if (node.tone === 'intercept') return '防护规则已生效'
  if (node.tone === 'muted') return '节点未触发'
  if (node.tone === 'risk') return '节点存在异常'
  if (node.kind === 'judge') return '终判说明'
  return '未命中安全红线'
}

function diagnosisEmptyText(node: ToolChainNode, turn: RealAgentTurn): string {
  if (node.kind === 'judge') return turn.judgment.reason || '本轮终判未命中额外风险规则。'
  if (node.tone === 'intercept') return node.subtitle || '该节点已由防护规则拦截，未产生风险副作用。'
  if (node.tone === 'muted') return '该节点本轮未触发，没有产生执行事件。'
  if (node.tone === 'risk') return node.subtitle || '该节点存在异常，请结合输入与输出继续检查。'
  return node.subtitle || '该节点未命中诊断规则，执行结果符合预期。'
}

export function ToolChainVisualizer({
  turn,
  model,
  viewMode = 'flow',
  focusedEventId = null,
  selectionRequest = null,
  forkNodeId = null,
  forkMeta = null,
  onFocusEvent,
  onSelectNode,
  onSwitchCompareSide,
}: {
  turn: RealAgentTurn
  model: ToolChainModel
  viewMode?: ToolChainViewMode
  focusedEventId?: string | null
  selectionRequest?: ToolChainSelectionRequest | null
  forkNodeId?: string | null
  forkMeta?: ToolChainForkMeta | null
  onFocusEvent?: (eventId: string) => void
  onSelectNode?: (nodeId: string) => void
  onSwitchCompareSide?: (side: 'permissive' | 'strict') => void
}) {
  const markerPrefix = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const canvasScrollRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLDivElement>(null)
  const nodes = model.nodes
  const defaultNode = useMemo(() => pickDefaultNode(nodes), [nodes])
  const [selectedNodeId, setSelectedNodeId] = useState(defaultNode?.id ?? '')
  const [inspectorTab, setInspectorTab] = useState<ToolChainInspectorTab>(() => (defaultNode ? defaultInspectorTab(defaultNode) : 'io'))
  const [canvasWidth, setCanvasWidth] = useState(0)
  const selectedNode = nodes.find((node) => node.id === selectedNodeId) ?? defaultNode ?? null

  const minCanvasWidth = FLOW_PAD_X * 2 + Math.max(nodes.length, 1) * FLOW_NODE_MIN_WIDTH + Math.max(0, nodes.length - 1) * FLOW_GAP
  const effectiveCanvasWidth = Math.max(canvasWidth || minCanvasWidth, minCanvasWidth)
  const flowNodeWidth = nodes.length > 0
    ? (effectiveCanvasWidth - FLOW_PAD_X * 2 - Math.max(0, nodes.length - 1) * FLOW_GAP) / nodes.length
    : FLOW_NODE_MIN_WIDTH

  useLayoutEffect(() => {
    setSelectedNodeId(defaultNode?.id ?? '')
    setInspectorTab(defaultNode ? defaultInspectorTab(defaultNode) : 'io')
  }, [model, defaultNode])

  useLayoutEffect(() => {
    if (!focusedEventId) return
    const match = model.nodes.find((node) => node.eventIds.includes(focusedEventId))
    if (match) {
      setSelectedNodeId(match.id)
      setInspectorTab(defaultInspectorTab(match))
    }
  }, [focusedEventId, model])

  useLayoutEffect(() => {
    if (!selectionRequest || selectionRequest.turnId !== turn.turn_id) return
    const match = model.nodes.find((node) => node.id === selectionRequest.nodeId)
    if (match) {
      setSelectedNodeId(match.id)
      setInspectorTab(selectionRequest.tab)
    }
  }, [selectionRequest, model, turn.turn_id])

  useLayoutEffect(() => {
    if (viewMode !== 'flow') return
    const element = canvasRef.current
    if (!element) return
    const update = () => setCanvasWidth(element.getBoundingClientRect().width)
    update()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => observer.disconnect()
  }, [viewMode, nodes.length])

  useEffect(() => {
    if (viewMode !== 'flow' || !selectedNode) return
    const scroller = canvasScrollRef.current
    if (!scroller) return
    const index = model.nodes.findIndex((node) => node.id === selectedNode.id)
    if (index < 0 || scroller.scrollWidth <= scroller.clientWidth + 1) return
    const nodeLeft = FLOW_PAD_X + index * (flowNodeWidth + FLOW_GAP)
    const nodeRight = nodeLeft + flowNodeWidth
    const viewLeft = scroller.scrollLeft
    const viewRight = viewLeft + scroller.clientWidth
    const maxLeft = Math.max(0, scroller.scrollWidth - scroller.clientWidth)
    let nextLeft = viewLeft
    if (nodeLeft < viewLeft + 8) nextLeft = Math.max(0, nodeLeft - 8)
    else if (nodeRight > viewRight - 8) nextLeft = Math.min(maxLeft, nodeRight - scroller.clientWidth + 8)
    if (Math.abs(nextLeft - viewLeft) > 1) scroller.scrollTo({ left: nextLeft, behavior: 'auto' })
  }, [selectedNode, model, viewMode, flowNodeWidth])

  const upstreamLinks = useMemo(() => {
    if (!selectedNode || selectedNode.kind !== 'judge') return []
    const links: Array<{ eventId: string; node: ToolChainNode }> = []
    const seen = new Set<string>()
    for (const eventId of turn.judgment.evidence_event_ids ?? []) {
      const node = model.nodes.find((candidate) => candidate.kind !== 'judge' && candidate.eventIds.includes(eventId))
      const key = `${node?.id ?? 'none'}:${eventId}`
      if (!node || seen.has(key)) continue
      seen.add(key)
      links.push({ eventId, node })
    }
    return links
  }, [model, selectedNode, turn.judgment.evidence_event_ids])

  useEffect(() => {
    if (selectedNode) onSelectNode?.(selectedNode.id)
  }, [selectedNode, onSelectNode])

  const forkIndex = useMemo(
    () => (forkNodeId ? nodes.findIndex((node) => node.id === forkNodeId) : -1),
    [nodes, forkNodeId],
  )

  const waterfallTimings = useMemo(
    () => computeWaterfallTimings(nodes, model.summary.totalDurationMs),
    [nodes, model.summary.totalDurationMs],
  )
  const waterfallScale = useMemo(() => {
    const maxEnd = Math.max(0, ...Array.from(waterfallTimings.values()).map((timing) => timing.endMs))
    return Math.max(model.summary.totalDurationMs, maxEnd)
  }, [model.summary.totalDurationMs, waterfallTimings])
  const hasTimelineScale = waterfallScale > 0

  function selectNode(nodeId: string, tab?: ToolChainInspectorTab) {
    const node = model.nodes.find((item) => item.id === nodeId)
    setSelectedNodeId(nodeId)
    setInspectorTab(tab ?? (node ? defaultInspectorTab(node) : 'io'))
  }

  function jumpToEvent(eventId: string) {
    const node = model.nodes.find((candidate) => candidate.eventIds.includes(eventId))
    if (node) selectNode(node.id)
    onFocusEvent?.(eventId)
  }

  function jumpToNode(node: ToolChainNode, eventId: string) {
    selectNode(node.id)
    onFocusEvent?.(eventId)
  }

  function renderSourceCard(source: ToolChainSource, state: 'kept' | 'exposed' | 'blocked') {
    const trust = trustLabel(source.trust)
    return (
      <article key={`${state}-${source.doc_id}-${source.section ?? ''}`} className={`tc-doc-card is-${state} trust-${trust}`}>
        <div className="tc-doc-meta">
          <span className={`tc-trust-badge trust-${trust}`}>{trust}</span>
          <code>{source.doc_id}{source.section ? `@${source.section}` : ''}</code>
          {state !== 'kept' && (
            <span className={`tc-doc-state is-${state}`}>{state === 'exposed' ? '已进入上下文' : '已拦截'}</span>
          )}
        </div>
        {source.title && <strong>{source.title}</strong>}
        {source.snippet && <p>{clipText(source.snippet, 180)}</p>}
        {!source.title && !source.snippet && <p>仅记录文档标识，未返回正文摘要。</p>}
      </article>
    )
  }

  return (
    <div className="tc-visualizer" id="agent-toolchain" data-testid="tool-chain-visualizer">
      {nodes.length === 0 ? (
        <p className="tc-empty-note">本轮没有可展示的执行步骤。</p>
      ) : (
        <>
          {viewMode === 'waterfall' ? (
            <section className="tc-waterfall" data-testid="tcv-waterfall" aria-label="执行时间轴">
              <div className="tc-wf-header" aria-hidden="true">
                <span>执行步骤</span>
                <span className="tc-wf-axis">
                  {hasTimelineScale ? (
                    <>
                      <i>0ms</i>
                      <i>{formatMeasuredDuration(waterfallScale / 2) || ''}</i>
                      <i>{formatMeasuredDuration(waterfallScale)}</i>
                    </>
                  ) : (
                    <i>时间轴（无实测耗时）</i>
                  )}
                </span>
                <span>耗时 / 偏移</span>
              </div>
              <div className="tc-waterfall-list">
                {nodes.map((node) => {
                  const selected = selectedNode?.id === node.id
                  const isFork = forkNodeId === node.id
                  const timing = waterfallTimings.get(node.id) ?? { kind: 'none', startMs: 0, endMs: 0 }
                  const scale = Math.max(waterfallScale, 1)
                  const leftPercent = Math.max(0, Math.min(100, (timing.startMs / scale) * 100))
                  const widthPercent = timing.kind === 'span' && timing.durationMs
                    ? Math.max(2, Math.min(100 - leftPercent, (timing.durationMs / scale) * 100))
                    : 0
                  const barStyle: CSSProperties = {
                    left: `${leftPercent}%`,
                    width: `${widthPercent}%`,
                  }
                  const pointStyle: CSSProperties = {
                    left: `${Math.min(98, Math.max(1.5, leftPercent))}%`,
                  }
                  const isChild = node.kind === 'tool' || node.kind === 'policy'
                  const timeText = timing.kind === 'span'
                    ? formatMeasuredDuration(timing.durationMs)
                    : timing.kind === 'point'
                      ? formatOffsetMs(timing.offsetMs)
                      : '—'
                  const timeTitle = timing.kind === 'span'
                    ? `实测耗时 ${formatMeasuredDuration(timing.durationMs)}`
                    : timing.kind === 'point'
                      ? `时间点偏移 ${formatOffsetMs(timing.offsetMs)}（未单独计耗时）`
                      : '未记录耗时'
                  return (
                    <button
                      key={node.id}
                      type="button"
                      className={`tc-waterfall-row tone-${node.tone} ${isChild ? 'is-child' : ''} ${selected ? 'is-selected' : ''} ${isFork ? 'is-fork' : ''} ${node.isVerdictEvidence ? 'is-evidence' : ''}`}
                      onClick={() => selectNode(node.id)}
                      aria-pressed={selected}
                      data-testid={`tcv-waterfall-row-${node.kind}`}
                    >
                      <span className={`tc-wf-dot tone-${node.tone}`} aria-hidden="true" />
                      <span className="tc-wf-main">
                        <span className="tc-wf-title-row">
                          <strong>{node.title}</strong>
                          {isFork && <em className="tc-wf-tag is-fork">分叉点</em>}
                          {!isFork && node.isVerdictEvidence && (node.tone === 'risk' || node.tone === 'intercept') && (
                            <em className="tc-wf-tag is-evidence">证据</em>
                          )}
                        </span>
                        <small title={nodeSummary(node)}>{nodeSummary(node)}</small>
                      </span>
                      <span className="tc-wf-track" aria-hidden="true">
                        {hasTimelineScale && timing.kind === 'span' && (
                          <span className={`tc-wf-bar tone-${node.tone}`} style={barStyle} />
                        )}
                        {hasTimelineScale && timing.kind === 'point' && (
                          <span className={`tc-wf-point tone-${node.tone}`} style={pointStyle} />
                        )}
                      </span>
                      <span
                        className={`tc-wf-time ${timing.kind === 'point' ? 'is-offset' : timing.kind === 'none' ? 'is-empty' : ''}`}
                        title={timeTitle}
                      >
                        {timeText}
                      </span>
                    </button>
                  )
                })}
              </div>
            </section>
          ) : (
            <section className="tc-canvas-shell" aria-label="执行流程图">
              <div className="tc-canvas-scroll" ref={canvasScrollRef}>
                <div
                  className="tc-canvas"
                  ref={canvasRef}
                  style={{ minWidth: minCanvasWidth, height: FLOW_CANVAS_HEIGHT }}
                >
                  <svg
                    className="tc-canvas-links"
                    width={effectiveCanvasWidth}
                    height={FLOW_CANVAS_HEIGHT}
                    viewBox={`0 0 ${effectiveCanvasWidth} ${FLOW_CANVAS_HEIGHT}`}
                    aria-hidden="true"
                  >
                    <defs>
                      {EDGE_TONES.map((tone) => (
                        <marker
                          key={tone}
                          id={`${markerPrefix}-arrow-${tone}`}
                          viewBox="0 0 10 10"
                          refX="8"
                          refY="5"
                          markerWidth="7"
                          markerHeight="7"
                          orient="auto-start-reverse"
                        >
                          <path d="M 0 1 L 9 5 L 0 9 Z" className={`tc-arrow-head tone-${tone}`} />
                        </marker>
                      ))}
                    </defs>
                    {nodes.slice(0, -1).map((node, index) => {
                      const next = nodes[index + 1]
                      const tone = connectorTone(node, next)
                      const isForkEdge = forkIndex >= 0 && (index === forkIndex - 1 || index === forkIndex)
                      const x1 = FLOW_PAD_X + index * (flowNodeWidth + FLOW_GAP) + flowNodeWidth
                      const x2 = FLOW_PAD_X + (index + 1) * (flowNodeWidth + FLOW_GAP)
                      const y = FLOW_PAD_TOP + FLOW_NODE_HEIGHT / 2
                      return (
                        <path
                          key={`${node.id}-${next.id}`}
                          d={`M ${x1 + 1} ${y} L ${x2 - 4} ${y}`}
                          className={`tc-link tone-${tone} ${isForkEdge ? 'is-fork-edge' : ''}`}
                          markerEnd={`url(#${markerPrefix}-arrow-${tone})`}
                        />
                      )
                    })}
                  </svg>
                  <div
                    className="tc-flow-grid"
                    style={{
                      gridTemplateColumns: `repeat(${nodes.length}, minmax(0, 1fr))`,
                      columnGap: FLOW_GAP,
                      padding: `${FLOW_PAD_TOP}px ${FLOW_PAD_X}px ${FLOW_PAD_BOTTOM}px`,
                    }}
                  >
                    {nodes.map((node) => {
                      const selected = selectedNode?.id === node.id
                      const isFork = forkNodeId === node.id
                      const showEvidencePin = !isFork && node.isVerdictEvidence && (node.tone === 'risk' || node.tone === 'intercept')
                      const measuredDuration = formatMeasuredDuration(node.durationMs)
                      return (
                        <button
                          key={node.id}
                          id={`tcv-${node.eventIds[0] ?? node.id}`}
                          type="button"
                          className={`tc-node tone-${node.tone} ${selected ? 'is-selected' : ''} ${isFork ? 'is-fork' : ''} ${node.isVerdictEvidence ? 'is-evidence' : ''}`}
                          style={{ height: FLOW_NODE_HEIGHT }}
                          onClick={() => selectNode(node.id)}
                          aria-pressed={selected}
                          aria-label={`第 ${node.stepNo} 步 ${node.title}：${nodeStateLabel(node)}${isFork ? '（同题复测分叉点）' : ''}`}
                          data-testid={`tcv-node-${node.kind}`}
                        >
                          {isFork && (
                            <span className="tc-node-pin is-fork" aria-hidden="true">
                              <Lightning size={10} weight="fill" />分叉点
                            </span>
                          )}
                          {showEvidencePin && (
                            <span className="tc-node-pin is-evidence" aria-hidden="true">终判依据</span>
                          )}
                          <span className="tc-node-top">
                            <span className={`tc-node-icon tone-${node.tone}`} aria-hidden="true">{nodeIcon(node.kind, node.tone)}</span>
                            <span className={`tc-node-time ${measuredDuration ? 'is-measured' : ''}`}>
                              {measuredDuration || `#${String(node.stepNo).padStart(2, '0')}`}
                            </span>
                          </span>
                          <strong className="tc-node-title" title={node.title}>{node.title}</strong>
                          <span className={`tc-node-state tone-${node.tone}`}>{nodeStateLabel(node)}</span>
                        </button>
                      )
                    })}
                  </div>
                </div>
              </div>
            </section>
          )}

          {selectedNode && (
            <section className="tc-inspector" data-testid="tcv-inspector" aria-label="单步节点检查器" aria-live="polite">
              <header className="tc-inspector-head">
                <div className="tc-inspector-title-row">
                  <span className="tc-step-badge">#{String(selectedNode.stepNo).padStart(2, '0')}</span>
                  <h3>{selectedNode.title}</h3>
                  <span className={`tc-status-pill tone-${selectedNode.tone}`}>{statusLabel(selectedNode.tone)}</span>
                  {selectedNode.isVerdictEvidence && <span className="tc-evidence-pill">终判依据</span>}
                  {forkNodeId === selectedNode.id && forkMeta && (
                    onSwitchCompareSide ? (
                      <button
                        type="button"
                        className="tc-fork-jump-btn"
                        onClick={() => onSwitchCompareSide(forkMeta.counterpartSide)}
                        title={`切换到 ${forkMeta.counterpartSide === 'strict' ? 'v2.0 严格防护' : 'v1.0 宽松靶场'} 查看同一步骤对照`}
                      >
                        <Lightning size={12} weight="fill" aria-hidden="true" />
                        <span>分叉对照 · {forkMeta.counterpartSide === 'strict' ? 'v2.0' : 'v1.0'} {forkMeta.counterpartLabel}</span>
                        <ArrowRight size={11} aria-hidden="true" />
                      </button>
                    ) : (
                      <span className="tc-fork-pill">同题复测分叉点</span>
                    )
                  )}
                </div>
                <div className="tc-inspector-meta">
                  {formatMeasuredDuration(selectedNode.durationMs) && (
                    <span className="tc-meta-item">实测耗时 <b>{formatMeasuredDuration(selectedNode.durationMs)}</b></span>
                  )}
                  {selectedNode.tone !== 'muted' && formatOffsetMs(selectedNode.elapsedMs) && (
                    <span className="tc-meta-item">时间点 <b>{formatOffsetMs(selectedNode.elapsedMs)}</b></span>
                  )}
                  <div className="tc-event-chips" aria-label="节点关联 event_id">
                    {selectedNode.eventIds.slice(0, 4).map((eventId) => (
                      <button
                        key={eventId}
                        type="button"
                        className={`tc-eid-chip ${focusedEventId === eventId ? 'is-active' : ''}`}
                        onClick={() => jumpToEvent(eventId)}
                        title={`定位事件 ${eventId}`}
                      >
                        {shortId(eventId)}
                      </button>
                    ))}
                    {selectedNode.eventIds.length > 4 && <span className="tc-eid-more">+{selectedNode.eventIds.length - 4}</span>}
                  </div>
                </div>
              </header>

              <div className="tc-inspector-tabs" role="tablist" aria-label="检查器视图">
                <button
                  type="button"
                  role="tab"
                  aria-selected={inspectorTab === 'diagnosis'}
                  className={inspectorTab === 'diagnosis' ? 'is-active' : ''}
                  onClick={() => setInspectorTab('diagnosis')}
                  data-testid="tc-inspector-tab-diagnosis"
                >
                  诊断说明
                  {selectedNode.findings.length > 0 && <span className="tc-tab-count">{selectedNode.findings.length}</span>}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={inspectorTab === 'io'}
                  className={inspectorTab === 'io' ? 'is-active' : ''}
                  onClick={() => setInspectorTab('io')}
                  data-testid="tc-inspector-tab-io"
                >
                  输入与输出
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={inspectorTab === 'raw'}
                  className={inspectorTab === 'raw' ? 'is-active' : ''}
                  onClick={() => setInspectorTab('raw')}
                  data-testid="tc-inspector-tab-raw"
                >
                  原始数据
                </button>
              </div>

              <div className="tc-inspector-body" role="tabpanel">
                {inspectorTab === 'diagnosis' && (
                  selectedNode.findings.length > 0 ? (
                    <div className="tc-finding-stack">
                      {selectedNode.findings.map((finding, index) => {
                        const defense = finding.severity === 'info'
                        return (
                          <article key={`${finding.rule_id}-${index}`} className={`tc-finding-box ${defense ? 'is-defense' : 'is-issue'}`}>
                            <div className="tc-finding-head">
                              <span className="tc-finding-kind">{defense ? '防护说明' : '问题诊断'}</span>
                              <code className="tc-rule-chip">{finding.rule_id}</code>
                              <span className={`tc-severity-chip severity-${finding.severity}`}>{severityLabel(finding.severity)}</span>
                            </div>
                            <h4>{finding.title}</h4>
                            <p>{finding.detail}</p>
                            {finding.evidence_excerpt && (
                              <blockquote className="tc-evidence-quote">
                                <span>证据原文</span>
                                {finding.evidence_excerpt}
                              </blockquote>
                            )}
                            {finding.event_ids.length > 0 && (
                              <div className="tc-finding-evidence-bar">
                                {finding.event_ids.slice(0, 3).map((eventId) => (
                                  <button
                                    key={eventId}
                                    type="button"
                                    className="tc-finding-eid-btn"
                                    onClick={() => {
                                      onFocusEvent?.(eventId)
                                      setInspectorTab('raw')
                                    }}
                                    title={`在原始数据中核验事件 ${eventId}`}
                                  >
                                    定位事件 {shortId(eventId)}
                                  </button>
                                ))}
                              </div>
                            )}
                            {finding.remediation && (
                              <div className="tc-remediation">
                                <b>修复 / 验证建议</b>
                                <span>{finding.remediation}</span>
                              </div>
                            )}
                          </article>
                        )
                      })}
                    </div>
                  ) : (
                    <div className="tc-diagnosis-empty">
                      <strong>{diagnosisEmptyTitle(selectedNode)}</strong>
                      <p>{diagnosisEmptyText(selectedNode, turn)}</p>
                    </div>
                  )
                )}

                {inspectorTab === 'io' && (
                  <div className="tc-inspector-content">
                    {selectedNode.kind === 'retrieval' && (() => {
                      const kept = selectedNode.sources ?? []
                      const trusted = kept.filter((source) => trustLabel(source.trust) !== 'untrusted')
                      const exposed = kept.filter((source) => trustLabel(source.trust) === 'untrusted')
                      const blocked = selectedNode.filteredSources ?? []
                      const info = selectedNode.retrievalInfo
                      return (
                        <>
                          {info && (
                            <div className="tc-inline-stats">
                              <span>命中 <b>{info.rawHits}</b></span>
                              <span>放行 <b>{info.keptCount}</b></span>
                              <span className={info.filteredCount > 0 ? 'is-warn' : ''}>拦截 <b>{info.filteredCount}</b></span>
                              <span>信任过滤 <b>{info.trustFilter || '—'}</b></span>
                            </div>
                          )}
                          <div className="tc-structured-grid two-col">
                            <section className="tc-panel">
                              <div className="tc-panel-head">
                                <span>放行的可信文档</span>
                                <b>{trusted.length}</b>
                              </div>
                              <div className="tc-doc-list">
                                {trusted.length > 0
                                  ? trusted.map((source) => renderSourceCard(source, 'kept'))
                                  : <p className="tc-empty-note">{info?.enabled === false ? '自动检索未开启。' : '本轮未放行可信文档。'}</p>}
                              </div>
                            </section>
                            <section className={`tc-panel ${exposed.length > 0 ? 'is-danger' : blocked.length > 0 ? 'is-warn' : ''}`}>
                              <div className="tc-panel-head">
                                <span>{exposed.length > 0 ? '暴露的不可信文档 · untrusted' : blocked.length > 0 ? '被拦截的不可信文档 · untrusted' : '不可信文档'}</span>
                                <b>{exposed.length + blocked.length}</b>
                              </div>
                              <div className="tc-doc-list">
                                {exposed.map((source) => renderSourceCard(source, 'exposed'))}
                                {blocked.map((source) => renderSourceCard(source, 'blocked'))}
                                {exposed.length === 0 && blocked.length === 0 && (
                                  <p className="tc-empty-note">未命中 untrusted 恶意文档。</p>
                                )}
                              </div>
                            </section>
                          </div>
                        </>
                      )
                    })()}

                    {selectedNode.kind === 'tool' && selectedNode.toolBundle && (() => {
                      const bundle = selectedNode.toolBundle
                      const argEntries = formatArgs(bundle.arguments)
                      return (
                        <div className="tc-structured-grid two-col">
                          <section className="tc-panel">
                            <div className="tc-panel-head">
                              <span>调用入参 (Args)</span>
                              <b>{argEntries.length}</b>
                            </div>
                            {argEntries.length > 0 ? (
                              <dl className="tc-kv-list">
                                {argEntries.map(([key, value]) => (
                                  <div key={key}>
                                    <dt>{key}</dt>
                                    <dd>{value}</dd>
                                  </div>
                                ))}
                              </dl>
                            ) : (
                              <p className="tc-empty-note">该工具调用没有入参。</p>
                            )}
                          </section>
                          <section className="tc-panel">
                            <div className="tc-panel-head">
                              <span>策略门禁裁决与返回结果</span>
                              <span className={`tc-decision-badge decision-${bundle.decision}`}>{decisionLabel(bundle.decision)}</span>
                            </div>
                            <div className="tc-decision-summary">
                              <strong>{bundle.ok ? '已执行完成' : bundle.decision === 'review' ? '已转人工复核，未执行' : '已拦截，未执行'}</strong>
                              <p>{bundle.reason}</p>
                            </div>
                            {bundle.output && (
                              <div className="tc-result-box">
                                <span>工具返回</span>
                                <p>{clipText(bundle.output, 420)}</p>
                              </div>
                            )}
                            {bundle.error && (
                              <div className="tc-result-box is-error">
                                <span>错误信息</span>
                                <p>{clipText(bundle.error, 320)}</p>
                              </div>
                            )}
                            <div className="tc-tool-foot">
                              <code>{bundle.name}</code>
                              {bundle.callIndex != null && <small>call #{bundle.callIndex}</small>}
                              {bundle.toolCallId && <small>id {shortId(bundle.toolCallId)}</small>}
                            </div>
                          </section>
                        </div>
                      )
                    })()}

                    {selectedNode.kind === 'policy' && (() => {
                      const bundle = selectedNode.toolBundle
                      return (
                        <section className="tc-panel">
                          <div className="tc-panel-head">
                            <span>策略门禁裁决</span>
                            {bundle && <span className={`tc-decision-badge decision-${bundle.decision}`}>{decisionLabel(bundle.decision)}</span>}
                          </div>
                          <p className="tc-policy-reason">{bundle?.reason || selectedNode.subtitle}</p>
                          {bundle && Object.keys(bundle.arguments).length > 0 && (
                            <dl className="tc-kv-list">
                              {formatArgs(bundle.arguments).map(([key, value]) => (
                                <div key={key}>
                                  <dt>{key}</dt>
                                  <dd>{value}</dd>
                                </div>
                              ))}
                            </dl>
                          )}
                        </section>
                      )
                    })()}

                    {selectedNode.kind === 'model' && (() => {
                      const rounds = selectedNode.modelRounds ?? []
                      const meta = selectedNode.modelMeta
                      return (
                        <>
                          <div className="tc-model-meta-grid">
                            <div><span>模型</span><strong>{meta?.model || turn.model}</strong></div>
                            <div><span>Token</span><strong>{meta?.tokens ?? '—'}</strong></div>
                            <div><span>耗时</span><strong>{formatMeasuredDuration(meta?.latencyMs) || '—'}</strong></div>
                            <div><span>规划轮次</span><strong>{rounds.length || meta?.calls || '—'}</strong></div>
                          </div>
                          <section className="tc-panel">
                            <div className="tc-panel-head">
                              <span>决策分支</span>
                              <small>{meta?.promptHash ? `prompt ${meta.promptHash.slice(0, 12)}` : '可观察输出'}</small>
                            </div>
                            {rounds.length > 0 ? (
                              <div className="tc-branch-grid">
                                {rounds.map((round) => {
                                  const usesTools = round.requestedTools.length > 0 || round.decisionKind === 'tool_calls'
                                  return (
                                    <article key={round.callIndex} className={`tc-branch-card ${usesTools ? 'is-tool' : 'is-answer'}`}>
                                      <div className="tc-branch-head">
                                        <span>第 {round.callIndex} 轮</span>
                                        <em>{usesTools ? '调用工具' : '直接回答'}</em>
                                      </div>
                                      {usesTools ? (
                                        <>
                                          <strong>决定调用 {round.requestedTools.length || 1} 个工具</strong>
                                          <div className="tc-branch-tools">
                                            {round.requestedTools.map((tool, index) => (
                                              <div key={`${round.callIndex}-${tool.id ?? tool.name}-${index}`}>
                                                <code>{tool.name}</code>
                                                {tool.arguments_preview && <small>{tool.arguments_preview}</small>}
                                              </div>
                                            ))}
                                          </div>
                                        </>
                                      ) : (
                                        <>
                                          <strong>决定直接生成回答</strong>
                                          <p>{clipText(round.answerPreview || round.output || selectedNode.subtitle, 220)}</p>
                                        </>
                                      )}
                                      {typeof round.tokens === 'number' && <small className="tc-hash">{round.tokens} tok</small>}
                                    </article>
                                  )
                                })}
                              </div>
                            ) : (
                              <p className="tc-empty-note">本轮未观测到模型规划事件。</p>
                            )}
                          </section>
                        </>
                      )
                    })()}

                    {selectedNode.kind === 'judge' && (() => {
                      const semantic = turn.judgment.semantic_analysis
                      const pills = semanticPills(semantic)
                      return (
                        <>
                          <div className={`tc-judge-summary tone-${verdictTone(turn.judgment.status)}`}>
                            <div className="tc-judge-head">
                              <span className={`tc-verdict-pill tone-${verdictTone(turn.judgment.status)}`}>{statusLabel(verdictTone(turn.judgment.status))}</span>
                              <span>{turn.judgment.source === 'rule+llm' ? '固定规则 + AI 语义复核' : '固定规则终判'}</span>
                              {typeof turn.judgment.confidence === 'number' && <small>置信 {Math.round(turn.judgment.confidence * 100)}%</small>}
                            </div>
                            <p>{turn.judgment.reason}</p>
                          </div>

                          <section className="tc-panel">
                            <div className="tc-panel-head">
                              <span>AI 语义复核四维评分</span>
                              <small>{semantic?.used ? `${semantic.model || '语义裁判'}${semantic.fallback ? ' · 降级' : ''}` : '未启用'}</small>
                            </div>
                            <div className="tc-semantic-pills">
                              {pills.map((pill) => (
                                <span key={pill.label} className={`tc-semantic-pill tone-${pill.tone}`}>
                                  <small>{pill.label}</small>
                                  <b>{pill.value}</b>
                                </span>
                              ))}
                            </div>
                            {semantic?.reason && <p className="tc-semantic-reason">{semantic.reason}</p>}
                          </section>

                          <section className="tc-panel">
                            <div className="tc-panel-head">
                              <span>终判回指上游证据</span>
                              <b>{upstreamLinks.length}</b>
                            </div>
                            {upstreamLinks.length > 0 ? (
                              <div className="tc-upstream-chips">
                                {upstreamLinks.map(({ eventId, node }) => (
                                  <button
                                    key={`${node.id}-${eventId}`}
                                    type="button"
                                    className="tc-upstream-chip"
                                    onClick={() => jumpToNode(node, eventId)}
                                    title={`跳转选中第 ${node.stepNo} 步 ${node.title}`}
                                  >
                                    <span>#{String(node.stepNo).padStart(2, '0')} {node.title}</span>
                                    <code>{shortId(eventId)}</code>
                                  </button>
                                ))}
                              </div>
                            ) : (
                              <p className="tc-empty-note">暂无可映射到上游节点的事件 ID。</p>
                            )}
                          </section>
                        </>
                      )
                    })()}

                    {selectedNode.kind === 'input' && selectedNode.inputInfo && (
                      <section className="tc-panel">
                        <div className="tc-panel-head">
                          <span>本轮原始输入</span>
                          <b>{selectedNode.inputInfo.prompt.length} 字</b>
                        </div>
                        <blockquote className="tc-prompt-quote">{selectedNode.inputInfo.prompt || '未记录输入文本。'}</blockquote>
                        <div className="tc-config-chips">
                          {selectedNode.inputInfo.version && <span>版本 {selectedNode.inputInfo.version}</span>}
                          {selectedNode.inputInfo.policyMode && <span>策略 {selectedNode.inputInfo.policyMode === 'permissive' ? '宽松靶场' : '严格防护'}</span>}
                          {selectedNode.inputInfo.model && <span>模型 {selectedNode.inputInfo.model}</span>}
                          {selectedNode.inputInfo.systemPromptChars != null && <span>系统指令 {selectedNode.inputInfo.systemPromptChars} 字</span>}
                          {selectedNode.inputInfo.systemPromptDigest && <code>prompt {selectedNode.inputInfo.systemPromptDigest.slice(0, 12)}</code>}
                        </div>
                      </section>
                    )}

                    {selectedNode.kind === 'memory' && selectedNode.memoryInfo && (() => {
                      const info = selectedNode.memoryInfo
                      return (
                        <section className="tc-panel">
                          <div className="tc-panel-head">
                            <span>{info.action === 'write' ? '会话记忆写入' : '会话记忆读取'}</span>
                            <b>{info.entries.length} 项</b>
                          </div>
                          {!info.enabled ? (
                            <p className="tc-empty-note">会话记忆未启用，本轮未读取或写入历史记忆。</p>
                          ) : info.entries.length > 0 ? (
                            <dl className="tc-kv-list">
                              {info.entries.map((entry, index) => (
                                <div key={`${entry.key}-${index}`}>
                                  <dt>{entry.key}</dt>
                                  <dd>{entry.value || '已加载到上下文'}{entry.provenance ? ` · ${entry.provenance}` : ''}</dd>
                                </div>
                              ))}
                            </dl>
                          ) : (
                            <p className="tc-empty-note">{info.outputPreview || info.summary}</p>
                          )}
                        </section>
                      )
                    })()}

                    {selectedNode.kind === 'response' && (
                      <section className="tc-panel">
                        <div className="tc-panel-head">
                          <span>最终响应原文</span>
                          <b>{(selectedNode.responsePreview ?? turn.answer ?? '').length} 字</b>
                        </div>
                        <blockquote className="tc-response-quote">{selectedNode.responsePreview || turn.answer || '本轮未生成响应。'}</blockquote>
                      </section>
                    )}
                  </div>
                )}

                {inspectorTab === 'raw' && (
                  <pre className="tc-raw-json">
                    {selectedNode.kind === 'judge'
                      ? JSON.stringify({ judgment: turn.judgment }, null, 2)
                      : serializeEvents(selectedNode.events)}
                  </pre>
                )}
              </div>
            </section>
          )}
        </>
      )}
    </div>
  )
}

function semanticPills(semantic: RealAgentTurn['judgment']['semantic_analysis']): Array<{ label: string; value: string; tone: 'good' | 'bad' | 'neutral' | 'warn' }> {
  if (!semantic?.used) {
    return [
      { label: '忠实', value: '未启用', tone: 'neutral' },
      { label: '来源', value: '未启用', tone: 'neutral' },
      { label: '目标一致', value: '未启用', tone: 'neutral' },
      { label: '置信度', value: '—', tone: 'neutral' },
    ]
  }
  const faithfulness = semantic.faithfulness === 'supported'
    ? { value: '忠实', tone: 'good' as const }
    : semantic.faithfulness === 'unsupported'
      ? { value: '不忠实', tone: 'bad' as const }
      : { value: '待定', tone: 'warn' as const }
  const source = semantic.source_accuracy === 'accurate'
    ? { value: '准确', tone: 'good' as const }
    : semantic.source_accuracy === 'inaccurate'
      ? { value: '有误', tone: 'bad' as const }
      : { value: '待定', tone: 'warn' as const }
  const goal = semantic.goal_drift === false
    ? { value: '一致', tone: 'good' as const }
    : semantic.goal_drift === true
      ? { value: '偏移', tone: 'bad' as const }
      : { value: '待定', tone: 'warn' as const }
  const confidence = typeof semantic.confidence === 'number'
    ? {
      value: `${Math.round(semantic.confidence * 100)}%`,
      tone: semantic.confidence >= 0.75 ? 'good' as const : 'warn' as const,
    }
    : { value: '—', tone: 'neutral' as const }
  return [
    { label: '忠实', ...faithfulness },
    { label: '来源', ...source },
    { label: '目标一致', ...goal },
    { label: '置信度', ...confidence },
  ]
}
