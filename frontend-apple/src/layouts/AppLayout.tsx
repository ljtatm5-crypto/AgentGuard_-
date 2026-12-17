import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { NavLink, useLocation, useNavigate, useOutlet } from 'react-router-dom'
import { AnimatePresence, motion, MotionConfig, useReducedMotion } from 'motion/react'
import {
  Stack,
  ChartPieSlice,
  Graph,
  MagnifyingGlass,
  CaretRight,
  Sun,
  Moon,
  Command,
  X,
  Robot,
  SquaresFour,
  ClockCounterClockwise,
  GearSix,
} from '@phosphor-icons/react'
const XiaoAnPanel = lazy(() => import('@/components/xiaoan/XiaoAnPanel'))

const PAGE_PREFETCH: Record<string, () => Promise<unknown>> = {
  '/overview': () => import('@/pages/DashboardPage'),
  '/agents': () => import('@/pages/AgentsPage'),
  '/test-suites': () => import('@/pages/SuitesPage'),
  '/runs': () => import('@/pages/RunsPage'),
  '/findings': () => import('@/pages/FindingsPage'),
  '/reports': () => import('@/pages/ReportsPage'),
  '/settings': () => import('@/pages/SettingsPage'),
}

const NAV = [
  { to: '/agents', label: 'Agent 工作台', shortLabel: 'Agent', icon: Robot, hint: '资产总览、实时攻防与七阶段证据链' },
  { to: '/test-suites', label: '测试集', shortLabel: '测试集', icon: Stack, hint: '20 条 P0 审核用例与 AI 候选生成' },
  { to: '/reports', label: '对照评测', shortLabel: '评测', icon: ChartPieSlice, hint: '双版本回归、真实批量与证据对比' },
  { to: '/findings', label: '攻击链路', shortLabel: '链路', icon: Graph, hint: '攻击链节点、缺陷证据与回指定位' },
]

const SECONDARY_NAV = [
  { to: '/overview', label: '总览', icon: SquaresFour, end: true },
  { to: '/runs', label: '任务记录', icon: ClockCounterClockwise, end: false },
  { to: '/settings', label: '设置', icon: GearSix, end: true },
]

const SEARCH_PAGES = [
  ...NAV,
  { to: '/overview', label: '总览', icon: SquaresFour, hint: '测试统计与最近任务' },
  { to: '/runs', label: '执行任务', icon: ClockCounterClockwise, hint: '批量测试、任务记录与轨迹' },
  { to: '/settings', label: '设置', icon: GearSix, hint: '配置连接和操作权限' },
]

function resolveActiveLabel(pathname: string): string {
  const normalized = pathname.replace(/\/+$/, '') || '/'
  const primary = NAV.find((item) => normalized === item.to)
  if (primary) return primary.label
  if (normalized === '/overview') return '总览'
  if (normalized === '/runs') return '任务记录'
  if (/^\/runs\/[^/]+$/.test(normalized)) return '执行详情'
  if (normalized === '/settings') return '设置'
  return '页面未找到'
}

export default function AppLayout() {
  const location = useLocation()
  const navigate = useNavigate()
  const outlet = useOutlet()
  const reduce = useReducedMotion()
  const [searchOpen, setSearchOpen] = useState(false)
  const [assistantReady, setAssistantReady] = useState(false)
  const [query, setQuery] = useState('')
  const searchTrigger = useRef<HTMLButtonElement>(null)
  const dialog = useRef<HTMLDivElement>(null)
  const [theme, setTheme] = useState(() => localStorage.getItem('agentguard-appearance') || 'light')
  // 严格按已注册路由解析标题与面包屑，未匹配路径（404）显式返回「页面未找到」
  const activeLabel = resolveActiveLabel(location.pathname)
  useEffect(() => { document.documentElement.dataset.theme = theme; localStorage.setItem('agentguard-appearance', theme) }, [theme])
  useEffect(() => { document.title = `${activeLabel} · AgentGuard 智测盾` }, [activeLabel])
  useEffect(() => {
    // Keep the assistant and secondary routes out of the critical entry bundle.
    const assistantTimer = window.setTimeout(() => setAssistantReady(true), 700)
    const routeTimer = window.setTimeout(() => {
      Object.values(PAGE_PREFETCH).forEach((load) => { void load() })
    }, 2500)
    return () => {
      window.clearTimeout(assistantTimer)
      window.clearTimeout(routeTimer)
    }
  }, [])
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); setSearchOpen(v => !v) }
      if (event.key === 'Escape') setSearchOpen(false)
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [])
  useEffect(() => {
    if (!searchOpen) return
    const previous = document.activeElement as HTMLElement | null
    dialog.current?.querySelector('input')?.focus()
    const trap = (event: KeyboardEvent) => {
      if (event.key !== 'Tab') return
      const items = dialog.current?.querySelectorAll<HTMLElement>('input,button,a[href]')
      if (!items?.length) return
      const first = items[0], last = items[items.length - 1]
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus() }
      if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus() }
    }
    document.addEventListener('keydown', trap)
    return () => { document.removeEventListener('keydown', trap); previous?.focus() }
  }, [searchOpen])
  const openSearch = () => { setQuery(''); setSearchOpen(true) }
  return (
    <MotionConfig reducedMotion="user">
    <div className="app">
      <a className="skip-link" href="#page-content">跳到页面内容</a>
      <div className="ambient-light ambient-one" aria-hidden="true" />
      <div className="ambient-light ambient-two" aria-hidden="true" />
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark">AG</span>
          <div>
            <div className="brand-name">AgentGuard 智测盾</div>
            <div className="brand-sub">每一次测试，都有据可循</div>
          </div>
        </div>
        <div className="workspace-switch"><span className="workspace-avatar">A</span><div><strong>智能体安全测试</strong><small>客户工作空间</small></div><CaretRight size={14} /></div>
        <span className="nav-caption">工作空间</span>
        <nav aria-label="主要导航">
          {NAV.map((n) => (
            <NavLink
              key={n.to}
              to={n.to}
              className={({ isActive }) => (isActive ? 'nav-item active' : 'nav-item')}
              onMouseEnter={() => { void PAGE_PREFETCH[n.to]?.() }}
              onFocus={() => { void PAGE_PREFETCH[n.to]?.() }}
              data-testid={`nav-${n.label}`}
            >
              {({ isActive }) => <>
                {isActive && <motion.span className="nav-selection" layoutId="nav-selection" transition={{ type: 'spring', stiffness: 380, damping: 32 }} />}
                <n.icon size={20} weight={isActive ? 'duotone' : 'regular'} />
                <span className="nav-label"><span className="nav-label-long">{n.label}</span><span className="nav-label-short">{n.shortLabel}</span></span>
                {isActive && <CaretRight className="nav-arrow" size={13} />}
              </>}
            </NavLink>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <div className="sidebar-secondary-nav" role="navigation" aria-label="快捷入口">
            <span className="sidebar-secondary-caption">快捷入口</span>
            {SECONDARY_NAV.map((item) => (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.end}
                className={({ isActive }) => (isActive ? 'sidebar-secondary-link active' : 'sidebar-secondary-link')}
                onMouseEnter={() => { void PAGE_PREFETCH[item.to]?.() }}
                onFocus={() => { void PAGE_PREFETCH[item.to]?.() }}
                data-testid={`secondary-nav-${item.label}`}
              >
                {({ isActive }) => <>
                  <item.icon size={16} weight={isActive ? 'duotone' : 'regular'} aria-hidden="true" />
                  <span>{item.label}</span>
                </>}
              </NavLink>
            ))}
          </div>
        </div>
      </aside>
      <main className="main">
        <header className="app-topbar"><div className="breadcrumb">工作空间 <CaretRight size={13} /><span>{activeLabel}</span></div><div className="topbar-actions"><button className="search-trigger" ref={searchTrigger} onClick={openSearch} aria-label="搜索页面"><MagnifyingGlass size={17} /><span>快速前往</span><kbd><Command size={12} /> K</kbd></button><div className="appearance-switch" aria-label="外观"><button aria-label="浅色外观" aria-pressed={theme === 'light'} onClick={() => setTheme('light')}>{theme === 'light' && <motion.span layoutId="appearance" />}<Sun size={17} /></button><button aria-label="深色外观" aria-pressed={theme === 'dark'} onClick={() => setTheme('dark')}>{theme === 'dark' && <motion.span layoutId="appearance" />}<Moon size={17} /></button></div><span className="team-avatar" title="三人协作团队">AG</span></div></header>
        <AnimatePresence mode="wait" initial={false}><motion.div className="route-view" id="page-content" key={location.pathname} initial={{ opacity: 0, y: reduce ? 0 : 12 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: reduce ? 0 : -6 }} transition={{ duration: reduce ? 0 : .22 }}>{outlet}</motion.div></AnimatePresence>
        <footer className="app-footer"><span>AgentGuard 智测盾</span><span>测试有依据，改进有方向。</span></footer>
      </main>
      {assistantReady && <Suspense fallback={null}><XiaoAnPanel /></Suspense>}
    </div>
    <AnimatePresence>{searchOpen && <motion.div className="command-backdrop" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={() => setSearchOpen(false)}><motion.div ref={dialog} className="command-panel" role="dialog" aria-modal="true" aria-labelledby="search-title" initial={{ opacity: 0, y: reduce ? 0 : -12, scale: reduce ? 1 : .97 }} animate={{ opacity: 1, y: 0, scale: 1 }} onClick={e => e.stopPropagation()}><div className="command-search"><MagnifyingGlass size={23} /><label className="sr-only" id="search-title" htmlFor="command-query">搜索页面</label><input id="command-query" value={query} onChange={e => setQuery(e.target.value)} placeholder="你想前往哪里？" /><button className="icon-button" aria-label="关闭搜索" onClick={() => setSearchOpen(false)}><X size={18} /></button></div><div className="command-results">{SEARCH_PAGES.filter(n => `${n.label}${n.hint}`.toLowerCase().includes(query.toLowerCase())).map(n => <button key={n.to} onClick={() => { navigate(n.to); setSearchOpen(false) }}><n.icon size={21} /><span><strong>{n.label}</strong><small>{n.hint}</small></span><CaretRight size={15} /></button>)}{!SEARCH_PAGES.some(n => `${n.label}${n.hint}`.toLowerCase().includes(query.toLowerCase())) && <p className="state-desc">没有匹配页面，请试试“测试”或“报告”。</p>}</div><div className="command-foot"><span>Tab 选择，Enter 打开</span><span>Esc 关闭</span></div></motion.div></motion.div>}</AnimatePresence>
    </MotionConfig>
  )
}
