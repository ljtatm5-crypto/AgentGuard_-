import { useEffect, useMemo, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import {
  ArrowRight,
  BookOpenText,
  ChatCircleText,
  CheckCircle,
  GraduationCap,
  PaperPlaneTilt,
  ShieldCheck,
  Sparkle,
  ThumbsDown,
  ThumbsUp,
  WarningCircle,
  X,
} from '@phosphor-icons/react'
import { api, ApiRequestError } from '@/api/client'
import type {
  AssistantAnswer,
  AssistantContext,
  AssistantEvidenceCard,
  AssistantSource,
  AssistantTutorial,
  AssistantTutorialSummary,
} from '@/types/api'
import { getXiaoAnContext, XIAOAN_CONTEXT_EVENT } from '@/utils/xiaoanContext'
import { XiaoAnMascot } from './XiaoAnMascot'

type ThinkingStage = 'considering' | 'searching'
type XiaoAnMode = 'qa' | 'teach'

type ChatItem =
  | { id: string; role: 'assistant'; answer: AssistantAnswer; messageId?: string; context: AssistantContext }
  | { id: string; role: 'user'; text: string }

const PAGE_QUESTIONS: Record<string, string[]> = {
  '/guide': ['第一次使用应该做什么？', 'AgentGuard 可以测试什么？', '校园沙盒和真实 DeepSeek 有什么区别？'],
  '/workbench': ['第一次使用应该做什么？', 'AgentGuard 可以测试什么？', '如何完成一次完整测试？'],
  '/test-suites': ['什么是 RAG 测试？', '什么是工具越权测试？', '如何编写预期行为？'],
  '/runs': ['如何阅读当前执行轨迹？', '解释这次测试为什么失败', '哪些事件可以证明工具被调用？'],
  '/findings': ['这条攻击链是否实际发生？', '为当前缺陷制定修复计划', '修复后应该测哪些用例？'],
  '/reports': ['Precision、Recall、F1 是什么？', '为什么待复核不能当作通过？', '如何比较修复前后版本？'],
}

const PAGE_LABELS: Record<string, string> = {
  '/guide': '项目导览', '/workbench': '对话演示', '/test-suites': '测试集', '/runs': '一键测评',
  '/findings': '攻击链', '/reports': '对照报告',
}

const ROUTE_ALIASES: Record<string, string> = {
  '/overview': '/workbench',
  '/agents': '/runs',
  '/settings': '/workbench',
  '/suites': '/test-suites',
}

function normalizeRoute(route: string | null | undefined): string | null {
  if (!route || !route.startsWith('/')) return null
  return ROUTE_ALIASES[route] ?? route
}

const XIAOAN_POS_KEY = 'agentguard.xiaoanLauncherPos.v1'
const DESKTOP_MIN_WIDTH = 1024
const LAUNCHER_SIZE = 86
const LAUNCHER_EDGE_PAD = 14

type LauncherPos = { x: number; y: number }

function clampLauncherPos(x: number, y: number): LauncherPos {
  if (typeof window === 'undefined') return { x, y }
  const maxX = Math.max(LAUNCHER_EDGE_PAD, window.innerWidth - LAUNCHER_SIZE - LAUNCHER_EDGE_PAD)
  const maxY = Math.max(LAUNCHER_EDGE_PAD, window.innerHeight - LAUNCHER_SIZE - LAUNCHER_EDGE_PAD)
  return {
    x: Math.min(Math.max(LAUNCHER_EDGE_PAD, Math.round(x)), maxX),
    y: Math.min(Math.max(LAUNCHER_EDGE_PAD, Math.round(y)), maxY),
  }
}

function readSavedLauncherPos(): LauncherPos | null {
  if (typeof window === 'undefined' || window.innerWidth < DESKTOP_MIN_WIDTH) return null
  try {
    const raw = window.localStorage.getItem(XIAOAN_POS_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<LauncherPos>
    if (typeof parsed.x === 'number' && typeof parsed.y === 'number') {
      return clampLauncherPos(parsed.x, parsed.y)
    }
  } catch {
    // ignore storage errors
  }
  return null
}

function pageKey(pathname: string): string {
  if (pathname.startsWith('/runs')) return '/runs'
  if (pathname.startsWith('/findings')) return '/findings'
  return PAGE_LABELS[pathname] ? pathname : '/workbench'
}

function greeting(context: AssistantContext): AssistantAnswer {
  const page = pageKey(context.page)
  return {
    conclusion: `你好，我是小安。我可以根据当前页面，带你完成${PAGE_LABELS[page]}相关操作，也会在选中真实运行或缺陷后解释证据。`,
    steps: [],
    evidence: [],
    sources: [],
    limitations: ['小安负责教学和建议；事实判定以 AgentGuard 固定规则和真实运行证据为准。'],
    suggested_questions: PAGE_QUESTIONS[page] || PAGE_QUESTIONS['/workbench'],
    mode: 'local_grounded',
    model_used: null,
    confidence: 1,
  }
}

function compactContext(page: string, search: string): AssistantContext {
  const params = new URLSearchParams(search)
  const global = getXiaoAnContext()
  const currentPage = pageKey(page)
  const globalMatchesPage = global.page === currentPage
  const runId = params.get('run') || (globalMatchesPage ? global.run_id : null) || (page.startsWith('/runs/') ? page.split('/')[2] : null)
  return {
    page: currentPage,
    agent_id: params.get('agent') || (globalMatchesPage ? global.agent_id : undefined),
    run_id: runId,
    case_id: params.get('case') || (globalMatchesPage ? global.case_id : undefined),
    finding_id: globalMatchesPage ? global.finding_id : undefined,
    event_ids: params.get('events')?.split(',').filter(Boolean) || (globalMatchesPage ? global.event_ids : []) || [],
  }
}

export default function XiaoAnPanel({ hideLauncher = false }: { hideLauncher?: boolean }) {
  const location = useLocation()
  const navigate = useNavigate()
  const [open, setOpen] = useState(false)
  const [input, setInput] = useState('')
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [mode, setMode] = useState<XiaoAnMode>('qa')
  const [loading, setLoading] = useState(false)
  const [thinkingStage, setThinkingStage] = useState<ThinkingStage>('considering')
  const [error, setError] = useState('')
  const [tutorials, setTutorials] = useState<AssistantTutorialSummary[]>([])
  const [tutorialsLoading, setTutorialsLoading] = useState(false)
  const [onlineModel, setOnlineModel] = useState<boolean | null>(null)
  const [tutorial, setTutorial] = useState<AssistantTutorial | null>(null)
  const [tutorialStep, setTutorialStep] = useState(0)
  const [context, setContext] = useState<AssistantContext>(() => compactContext(location.pathname, location.search))
  const [messages, setMessages] = useState<ChatItem[]>(() => [{ id: 'greeting', role: 'assistant', answer: greeting(context), context }])
  const [feedback, setFeedback] = useState<Record<string, -1 | 1>>({})
  const endRef = useRef<HTMLDivElement>(null)
  const lastQuestionRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const launcherRef = useRef<HTMLButtonElement>(null)
  const closeButtonRef = useRef<HTMLButtonElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const wasOpenRef = useRef(false)
  const [isDesktop, setIsDesktop] = useState(() => (
    typeof window !== 'undefined' ? window.innerWidth >= DESKTOP_MIN_WIDTH : true
  ))
  const [launcherPos, setLauncherPos] = useState<LauncherPos | null>(() => readSavedLauncherPos())
  const [dragging, setDragging] = useState(false)
  const dragRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    originX: number
    originY: number
    moved: boolean
  } | null>(null)
  const justDraggedRef = useRef(false)

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onResize = () => {
      const desktop = window.innerWidth >= DESKTOP_MIN_WIDTH
      setIsDesktop(desktop)
      if (desktop) {
        setLauncherPos(prev => (prev ? clampLauncherPos(prev.x, prev.y) : null))
      }
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  function onLauncherPointerDown(event: ReactPointerEvent<HTMLButtonElement>) {
    if (!isDesktop || event.button !== 0) return
    const rect = event.currentTarget.getBoundingClientRect()
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: rect.left,
      originY: rect.top,
      moved: false,
    }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  function onLauncherPointerMove(event: ReactPointerEvent<HTMLButtonElement>) {
    const state = dragRef.current
    if (!state || state.pointerId !== event.pointerId) return
    const dx = event.clientX - state.startX
    const dy = event.clientY - state.startY
    if (!state.moved && Math.hypot(dx, dy) >= 6) {
      state.moved = true
      setDragging(true)
    }
    if (state.moved) {
      setLauncherPos(clampLauncherPos(state.originX + dx, state.originY + dy))
    }
  }

  function finishLauncherDrag(event: ReactPointerEvent<HTMLButtonElement>) {
    const state = dragRef.current
    if (!state || state.pointerId !== event.pointerId) return
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    dragRef.current = null
    if (state.moved) {
      const finalPos = clampLauncherPos(
        state.originX + (event.clientX - state.startX),
        state.originY + (event.clientY - state.startY),
      )
      setLauncherPos(finalPos)
      setDragging(false)
      justDraggedRef.current = true
      try {
        window.localStorage.setItem(XIAOAN_POS_KEY, JSON.stringify(finalPos))
      } catch {
        // ignore storage errors
      }
      window.setTimeout(() => { justDraggedRef.current = false }, 80)
    }
  }

  useEffect(() => {
    const next = compactContext(location.pathname, location.search)
    setContext(next)
    setMessages(current => current.length === 1 ? [{ id: 'greeting', role: 'assistant', answer: greeting(next), context: next }] : current)
  }, [location.pathname, location.search])

  useEffect(() => {
    const sync = () => setContext(compactContext(location.pathname, location.search))
    window.addEventListener(XIAOAN_CONTEXT_EVENT, sync)
    return () => window.removeEventListener(XIAOAN_CONTEXT_EVENT, sync)
  }, [location.pathname, location.search])

  useEffect(() => {
    if (!open || onlineModel !== null) return
    api.getCapabilities()
      .then(capabilities => setOnlineModel(Boolean(capabilities.xiaoan_llm_enabled)))
      .catch(() => setOnlineModel(false))
  }, [open, onlineModel])

  useEffect(() => {
    if (!open || tutorials.length) return
    let active = true
    setTutorialsLoading(true)
    api.listAssistantTutorials()
      .then(items => { if (active) setTutorials(items) })
      .catch((e: unknown) => {
        if (active) setError(e instanceof ApiRequestError ? e.message : '教学流程加载失败，请稍后重试')
      })
      .finally(() => { if (active) setTutorialsLoading(false) })
    return () => { active = false }
  }, [open, tutorials.length])

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [messages, loading])

  // 从教学切回问答时，列表会重新挂载并回到顶部；直接定位到最近一次提问
  useEffect(() => {
    if (mode !== 'qa') return
    lastQuestionRef.current?.scrollIntoView({ behavior: 'auto', block: 'start' })
  }, [mode])

  const orderedTutorials = useMemo(() => {
    const current = pageKey(context.page)
    return [...tutorials].sort((a, b) => Number(b.page === current) - Number(a.page === current))
  }, [tutorials, context.page])

  const quickQuestions = useMemo(() => {
    const latest = [...messages].reverse().find(item => item.role === 'assistant') as Extract<ChatItem, { role: 'assistant' }> | undefined
    return latest?.answer.suggested_questions?.length ? latest.answer.suggested_questions : PAGE_QUESTIONS[pageKey(context.page)] || PAGE_QUESTIONS['/workbench']
  }, [messages, context.page])

  async function send(question = input) {
    const trimmed = question.trim()
    if (!trimmed || loading) return
    setInput('')
    setError('')
    setMessages(current => [...current, { id: `user-${Date.now()}`, role: 'user', text: trimmed }])
    setLoading(true)
    setThinkingStage('considering')
    const startedAt = Date.now()
    const stageTimer = window.setTimeout(() => setThinkingStage('searching'), 480)
    const settle = async () => {
      const remaining = 900 - (Date.now() - startedAt)
      if (remaining > 0) await new Promise(resolve => window.setTimeout(resolve, remaining))
    }
    try {
      const response = await api.assistantChat({ session_id: sessionId, message: trimmed, context })
      await settle()
      setSessionId(response.session_id)
      setMessages(current => [...current, { id: response.message_id, role: 'assistant', answer: response.answer, messageId: response.message_id, context: { ...context } }])
    } catch (e) {
      await settle()
      setError(e instanceof ApiRequestError ? e.message : '小安暂时无法回答，请稍后重试')
    } finally {
      window.clearTimeout(stageTimer)
      setLoading(false)
    }
  }

  async function openTutorial(id: string) {
    setError('')
    setMode('teach')
    try {
      const data = await api.getAssistantTutorial(id)
      setTutorial(data)
      setTutorialStep(0)
    } catch (e) {
      setError(e instanceof ApiRequestError ? e.message : '教学流程加载失败')
    }
  }

  async function rate(messageId: string, rating: -1 | 1) {
    setFeedback(current => ({ ...current, [messageId]: rating }))
    try {
      await api.assistantFeedback({ message_id: messageId, rating })
    } catch (e) {
      setFeedback(current => {
        const next = { ...current }
        delete next[messageId]
        return next
      })
      setError(e instanceof ApiRequestError ? e.message : '反馈提交失败，请稍后重试')
    }
  }

  function go(route: string | null | undefined, keepOpen = false) {
    const target = normalizeRoute(route)
    if (!target) return
    navigate(target)
    if (!keepOpen) setOpen(false)
  }

  // 教学模式（包括选择教程列表与步骤讲解）都让出左侧/上方页面操作区；
  // 只有问答态是真正的模态抽屉，需要焦点陷阱。
  const isTeaching = open && mode === 'teach'

  useEffect(() => {
    if (!open) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setOpen(false)
        return
      }
      if (event.key !== 'Tab' || isTeaching) return
      const items = panelRef.current?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), textarea:not([disabled]), input:not([disabled]), a[href], select:not([disabled])',
      )
      if (!items?.length) return
      const first = items[0]
      const last = items[items.length - 1]
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [open, isTeaching])

  useEffect(() => {
    if (open) {
      wasOpenRef.current = true
      previousFocusRef.current = document.activeElement as HTMLElement | null
      const frame = window.requestAnimationFrame(() => closeButtonRef.current?.focus())
      return () => window.cancelAnimationFrame(frame)
    }
    if (!wasOpenRef.current) return
    wasOpenRef.current = false
    const frame = window.requestAnimationFrame(() => {
      ;(launcherRef.current ?? previousFocusRef.current)?.focus()
    })
    return () => window.cancelAnimationFrame(frame)
  }, [open])

  const tipOnRight = isDesktop && launcherPos !== null && typeof window !== 'undefined' && launcherPos.x < window.innerWidth / 2

  return (
    <>
      {!open && !hideLauncher && (
        <button
          ref={launcherRef}
          type="button"
          className={`xiaoan-launcher${dragging ? ' is-dragging' : ''}${tipOnRight ? ' tip-right' : ''}`}
          style={isDesktop && launcherPos ? { left: launcherPos.x, top: launcherPos.y, right: 'auto', bottom: 'auto' } : undefined}
          onPointerDown={onLauncherPointerDown}
          onPointerMove={onLauncherPointerMove}
          onPointerUp={finishLauncherDrag}
          onPointerCancel={finishLauncherDrag}
          onClick={() => {
            if (justDraggedRef.current) return
            setError('')
            setOpen(true)
          }}
          aria-label="打开小安教学助手（可拖动移动位置）"
          aria-haspopup="dialog"
          data-testid="xiaoan-launcher"
        >
          <Sparkle size={20} weight="fill" className="xiaoan-mobile-sparkle" aria-hidden="true" />
          <span className="xiaoan-desktop-mascot" aria-hidden="true">
            <XiaoAnMascot size={82} />
          </span>
          <span className="xiaoan-launcher-tip" aria-hidden="true">问小安 · 可拖动</span>
          <span>小安</span>
        </button>
      )}
      {open && (
        <section
          className={`xiaoan-backdrop${isTeaching ? ' is-teaching' : ''}`}
          aria-label="小安教学助手"
          onMouseDown={(event) => { if (event.target === event.currentTarget) setOpen(false) }}
        >
          <div ref={panelRef} className="xiaoan-panel" role="dialog" aria-modal={isTeaching ? undefined : true} aria-labelledby="xiaoan-title" data-testid="xiaoan-panel">
            <header className="xiaoan-head">
              <div className="xiaoan-identity">
                <span className="xiaoan-mark">
                  <Sparkle size={20} weight="fill" className="xiaoan-mobile-sparkle" aria-hidden="true" />
                  <XiaoAnMascot size={36} className="xiaoan-desktop-mascot" animated={false} />
                </span>
                <div>
                  <h2 id="xiaoan-title">小安</h2>
                  <p>AgentGuard 教学助手 · 当前页面：{PAGE_LABELS[pageKey(context.page)]}</p>
                </div>
              </div>
              <button ref={closeButtonRef} type="button" className="xiaoan-close" onClick={() => setOpen(false)} aria-label="关闭小安"><X size={19} /></button>
            </header>

            <div className="xiaoan-context-bar">
              <ShieldCheck size={16} weight="duotone" aria-hidden="true" />
              <span>{context.run_id || context.finding_id ? '已带入当前授权证据上下文' : mode === 'teach' ? '当前为分步教学模式' : onlineModel ? '在线模型 · 工作区数据已接入' : '当前为本地知识问答'}</span>
              <span className={`xiaoan-mode${onlineModel ? ' is-online' : ''}`}>{context.run_id || context.finding_id ? '证据感知' : mode === 'teach' ? '步骤引导' : onlineModel ? '在线模型' : '本地知识'}</span>
            </div>

            <div className="xiaoan-mode-switch" role="group" aria-label="小安工作模式">
              <button type="button" className={mode === 'qa' ? 'active' : ''} aria-pressed={mode === 'qa'} onClick={() => setMode('qa')}>
                <ChatCircleText size={15} weight="duotone" aria-hidden="true" /> 问答模式
              </button>
              <button type="button" className={mode === 'teach' ? 'active' : ''} aria-pressed={mode === 'teach'} onClick={() => setMode('teach')}>
                <GraduationCap size={15} weight="duotone" aria-hidden="true" /> 教学模式
              </button>
            </div>

            {mode === 'qa' ? (
              <>
                <div className="xiaoan-messages" data-testid="xiaoan-messages">
                  {messages.map((item, index) => item.role === 'user' ? (
                    <div
                      key={item.id}
                      className="xiaoan-message user"
                      ref={index === messages.map(m => m.role).lastIndexOf('user') ? lastQuestionRef : undefined}
                    ><p>{item.text}</p></div>
                  ) : (
                    <AssistantMessage key={item.id} answer={item.answer} context={item.context} messageId={item.messageId} rated={item.messageId ? feedback[item.messageId] : undefined} onRate={rate} onNavigate={go} />
                  ))}
                  {loading && (
                    <div className="xiaoan-message assistant xiaoan-thinking" role="status" aria-live="polite">
                      <span /><span /><span />
                      <small>{thinkingStage === 'considering' ? '小安正在考虑中…' : '正在检索已审核知识与当前证据…'}</small>
                    </div>
                  )}
                  {error && <p className="form-error" role="alert">{error}</p>}
                  <div ref={endRef} />
                </div>

                <div className="xiaoan-quick">
                  {quickQuestions.slice(0, 4).map(question => <button key={question} type="button" disabled={loading} onClick={() => void send(question)}>{question}</button>)}
                </div>

                <form className="xiaoan-input" onSubmit={event => { event.preventDefault(); void send() }}>
                  <label className="sr-only" htmlFor="xiaoan-question">问小安</label>
                  <textarea id="xiaoan-question" value={input} onChange={event => setInput(event.target.value)} onKeyDown={event => {
                    // Enter 发送，Shift+Enter 换行；输入法选字过程中的回车不触发发送
                    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                      event.preventDefault()
                      if (input.trim() && !loading) void send()
                    }
                  }} placeholder="问小安：下一步该怎么做？（Enter 发送，Shift+Enter 换行）" rows={2} />
                  <button type="submit" className="xiaoan-send" disabled={!input.trim() || loading} aria-label="发送问题"><PaperPlaneTilt size={18} weight="fill" /></button>
                </form>
              </>
            ) : tutorial ? (
              <div className="xiaoan-tutorial" data-testid="xiaoan-tutorial">
                <button type="button" className="xiaoan-back-link" onClick={() => setTutorial(null)}>返回教学模式</button>
                <span className="xiaoan-eyebrow">跟着小安学 · 第 {tutorialStep + 1} / {tutorial.steps.length} 步</span>
                <h3>{tutorial.steps[tutorialStep].title}</h3>
                <p>{tutorial.steps[tutorialStep].detail}</p>
                <div className="xiaoan-tutorial-progress">
                  {tutorial.steps.map((step, index) => <i key={step.title} className={index <= tutorialStep ? 'active' : ''} />)}
                </div>
                <div className="xiaoan-tutorial-actions">
                  <button type="button" className="btn" disabled={tutorialStep === 0} onClick={() => setTutorialStep(value => Math.max(0, value - 1))}>上一步</button>
                  <button type="button" className="btn btn-primary" onClick={() => {
                    const nextStep = Math.min(tutorialStep + 1, tutorial.steps.length - 1)
                    const route = tutorial.steps[tutorialStep].route
                    if (tutorialStep < tutorial.steps.length - 1) setTutorialStep(nextStep)
                    go(route, true)
                  }}>
                    {tutorial.steps[tutorialStep].action_label} <ArrowRight size={15} />
                  </button>
                  <button type="button" className="btn" disabled={tutorialStep >= tutorial.steps.length - 1} onClick={() => setTutorialStep(value => Math.min(tutorial.steps.length - 1, value + 1))}>下一步</button>
                </div>
                <p className="xiaoan-tutorial-note">点击操作会跳到对应页面并定位，同时继续下一步教学；按 Esc 可关闭小安。</p>
              </div>
            ) : (
              <div className="xiaoan-teach" data-testid="xiaoan-teach">
                <span className="xiaoan-eyebrow"><GraduationCap size={15} weight="duotone" /> 教学模式</span>
                <h3>跟着小安，按步骤完成一次操作</h3>
                <p>选择一个主题，小安会说明每一步做什么、去哪里，以及如何核对结果与证据。</p>
                {error && <p className="form-error" role="alert">{error}</p>}
                {tutorialsLoading ? (
                  <p className="xiaoan-teach-empty">正在加载教学流程…</p>
                ) : orderedTutorials.length === 0 ? (
                  <p className="xiaoan-teach-empty">暂时没有可用的教学流程，请切换到问答模式继续。</p>
                ) : (
                  <div className="xiaoan-tutorial-list">
                    {orderedTutorials.map(item => (
                      <button key={item.id} type="button" onClick={() => void openTutorial(item.id)}>
                        <span><strong>{item.title}</strong><small>{item.description}</small></span>
                        <span>
                          {item.page === pageKey(context.page) && <em className="xiaoan-page-tag">本页推荐</em>}
                          {item.step_count} 步 <ArrowRight size={13} />
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </section>
      )}
    </>
  )
}

function AssistantMessage({ answer, context, messageId, rated, onRate, onNavigate }: {
  answer: AssistantAnswer
  context: AssistantContext
  messageId?: string
  rated?: -1 | 1
  onRate: (messageId: string, rating: -1 | 1) => void
  onNavigate: (route: string | null | undefined) => void
}) {
  return (
    <article className="xiaoan-message assistant">
      <div className="xiaoan-answer-head">
        <span className="xiaoan-answer-mark">
          <Sparkle size={15} weight="fill" className="xiaoan-mobile-sparkle" aria-hidden="true" />
          <XiaoAnMascot size={24} className="xiaoan-desktop-mascot" animated={false} />
        </span>
        <strong>{answer.mode === 'mock_grounded' ? '小安 · 示例回答' : answer.mode === 'llm_general' ? '小安 · 通用回答' : answer.mode === 'llm_grounded' ? '小安 · 模型回答' : '小安 · 知识回答'}</strong>
        {answer.confidence >= 0.4 ? <span>{Math.round(answer.confidence * 100)}% 置信度</span> : <span>知识范围外</span>}
      </div>
      <p className="xiaoan-conclusion">{answer.conclusion}</p>
      {answer.steps.length > 0 && <ol className="xiaoan-steps">{answer.steps.map((step, index) => (
        <li key={`${step.title}-${index}`}>
          <span>{index + 1}</span>
          <div><strong>{step.title}</strong><p>{step.detail}</p>{step.route && <button type="button" onClick={() => onNavigate(step.route)}>{step.action_label || '定位操作'} <ArrowRight size={13} /></button>}</div>
        </li>
      ))}</ol>}
      {answer.evidence.length > 0 && <EvidenceList evidence={answer.evidence} context={context} onNavigate={onNavigate} />}
      {answer.sources.length > 0 && <SourceReferences sources={answer.sources} onNavigate={onNavigate} />}
      {answer.limitations.length > 0 && <div className="xiaoan-limitations"><WarningCircle size={15} /><span>{answer.limitations[0]}</span></div>}
      {messageId && (
        <div className="xiaoan-feedback">
          <span>这个回答有帮助吗？</span>
          <button type="button" className={rated === 1 ? 'active' : ''} onClick={() => onRate(messageId, 1)} aria-label="有帮助"><ThumbsUp size={15} /></button>
          <button type="button" className={rated === -1 ? 'active' : ''} onClick={() => onRate(messageId, -1)} aria-label="没有帮助"><ThumbsDown size={15} /></button>
        </div>
      )}
    </article>
  )
}

function EvidenceList({ evidence, context, onNavigate }: { evidence: AssistantEvidenceCard[]; context: AssistantContext; onNavigate: (route: string | null | undefined) => void }) {
  return (
    <div className="xiaoan-evidence">
      <span className="xiaoan-eyebrow"><CheckCircle size={15} /> 真实证据（{evidence.length}）</span>
      {evidence.slice(0, 5).map((item, index) => (
        <details key={`${item.label}-${index}`}>
          <summary><strong>{item.label}</strong><span>{item.status === 'observed' ? '实际观测' : item.status === 'inferred' ? '推断' : '不可观测'}</span></summary>
          <p>{item.detail}</p>
          {item.event_ids.length > 0 && (
            <button
              type="button"
              disabled={!context.run_id || !context.case_id}
              title={!context.run_id || !context.case_id ? '请先选中具体运行或用例后再定位事件' : undefined}
              onClick={() => {
                if (!context.run_id || !context.case_id) return
                onNavigate(`/runs?${new URLSearchParams({ run: context.run_id, case: context.case_id, events: item.event_ids.join(',') })}`)
              }}
            >
              {context.run_id && context.case_id ? `事件：${item.event_ids.join(', ')}` : '选中运行或缺陷后可定位事件'} <ArrowRight size={12} />
            </button>
          )}
        </details>
      ))}
    </div>
  )
}

function SourceReferences({ sources, onNavigate }: { sources: AssistantSource[]; onNavigate: (route: string | null | undefined) => void }) {
  return (
    <div className="xiaoan-sources">
      <span className="xiaoan-eyebrow"><BookOpenText size={15} /> 引用来源</span>
      {sources.slice(0, 4).map((source, index) => (
        <details key={source.id}>
          <summary><span>{index + 1}</span><strong>{source.title}</strong><small>{source.heading}</small></summary>
          <p>{source.excerpt}</p>
          <button type="button" onClick={() => onNavigate(source.route)}>打开相关页面 <ArrowRight size={12} /></button>
        </details>
      ))}
    </div>
  )
}
