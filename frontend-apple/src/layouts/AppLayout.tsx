import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { NavLink, useLocation, useNavigate, useOutlet } from 'react-router-dom'
import { AnimatePresence, motion, MotionConfig, useReducedMotion } from 'motion/react'
import { Lightning, Stack, PlayCircle, ChartPieSlice, Graph, MagnifyingGlass, CaretRight, Command, X, TerminalWindow, Key } from '@phosphor-icons/react'
import { getControlKey, setControlKey, USE_MOCK } from '@/api/client'
const XiaoAnPanel = lazy(() => import('@/components/xiaoan/XiaoAnPanel'))

const PAGE_PREFETCH: Record<string, () => Promise<unknown>> = {
  '/workbench': () => import('@/pages/WorkbenchPage'),
  '/test-suites': () => import('@/pages/SuitesPage'),
  '/runs': () => import('@/pages/RunsPage'),
  '/findings': () => import('@/pages/FindingsPage'),
  '/reports': () => import('@/pages/ReportsPage'),
  '/guide': () => import('@/pages/GuidePage'),
}

const NAV = [
  { to: '/workbench', label: '对话演示', shortLabel: '演示', navKey: '对话演示', icon: TerminalWindow, hint: '一问一答，看清拦不拦' },
  { to: '/test-suites', label: '测试集', shortLabel: '测试集', navKey: '测试集', icon: Stack, hint: '20 条校园用例白话清单' },
  { to: '/runs', label: '一键测评', shortLabel: '测评', navKey: '执行任务', icon: PlayCircle, hint: '批量跑完并白话总结' },
  { to: '/reports', label: '对照报告', shortLabel: '报告', navKey: '报告与回归', icon: ChartPieSlice, hint: '缺陷版 vs 修复版' },
  { to: '/findings', label: '攻击链', shortLabel: '攻击链', navKey: '攻击链与缺陷', icon: Graph, hint: '证据回指' },
]

const SEARCH_ENTRIES = [
  ...NAV,
  { to: '/guide', label: '项目导览', shortLabel: '导览', navKey: '导览', icon: Lightning, hint: '用规则链演示项目目的' },
]

export default function AppLayout() {
  const location = useLocation()
  const navigate = useNavigate()
  const outlet = useOutlet()
  const reduce = useReducedMotion()
  const [searchOpen, setSearchOpen] = useState(false)
  const [keyOpen, setKeyOpen] = useState(false)
  const [keyDraft, setKeyDraft] = useState('')
  const [assistantReady, setAssistantReady] = useState(false)
  const [query, setQuery] = useState('')
  const searchTrigger = useRef<HTMLButtonElement>(null)
  const dialog = useRef<HTMLDivElement>(null)
  // 未匹配任何导航项时（如 404），不能沿用 NAV[0] 的标签，否则标题与面包屑会误报「总览」
  const active = location.pathname === '/'
    ? NAV[0]
    : location.pathname === '/guide'
      ? { ...NAV[0], label: '项目导览', shortLabel: '导览', hint: '用规则链演示项目目的' }
      : NAV.find(n => location.pathname === n.to || location.pathname.startsWith(`${n.to}/`))
      ?? { ...NAV[0], label: '页面未找到', shortLabel: '未找到', hint: '该地址不在导航范围内' }
  useEffect(() => { document.title = `${active.label} · AgentGuard 智测盾` }, [active.label])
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
      if (event.key === 'Escape') { setSearchOpen(false); setKeyOpen(false) }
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
  const isWorkbench = location.pathname.startsWith('/workbench')
  return (
    <MotionConfig reducedMotion="user">
    <div className={`app${isWorkbench ? ' app-workbench' : ''}`}>
      <a className="skip-link" href="#page-content">跳到页面内容</a>
      {!isWorkbench && <div className="ambient-light ambient-one" aria-hidden="true" />}
      {!isWorkbench && <div className="ambient-light ambient-two" aria-hidden="true" />}
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark">AG</span>
          <div>
            <div className="brand-name">AgentGuard 智测盾</div>
            <div className="brand-sub">每一次测试，都有据可循</div>
          </div>
        </div>
        <NavLink to="/guide" className="workspace-switch" aria-label="项目导览：用规则链动态演示项目目的"><span className="workspace-avatar"><Lightning size={16} weight="fill" aria-hidden="true" /></span><div><strong>项目导览</strong><small>规则链动态演示</small></div><CaretRight size={14} /></NavLink>
        <span className="nav-caption">工作区</span>
        <nav aria-label="主要导航">
          {NAV.map((n) => (
            <NavLink
              key={n.to}
              to={n.to}
              className={({ isActive }) => (isActive ? 'nav-item active' : 'nav-item')}
              onMouseEnter={() => { void PAGE_PREFETCH[n.to]?.() }}
              onFocus={() => { void PAGE_PREFETCH[n.to]?.() }}
              data-testid={`nav-${n.navKey}`}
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
          <div className="sidebar-status">
            <span className="sidebar-status-dot" aria-hidden="true" />
            <div>
              <strong>本地运行环境</strong>
              <small>规则优先 · 20 条基准用例</small>
            </div>
          </div>
        </div>
      </aside>
      <main className="main">
        <header className="app-topbar"><div className="breadcrumb">工作空间 <CaretRight size={13} /><span>{active.label}</span></div><div className="topbar-actions">{!USE_MOCK && <button type="button" className={`search-trigger key-trigger${getControlKey() ? ' is-set' : ''}`} onClick={() => { setKeyDraft(''); setKeyOpen(true) }} aria-label={getControlKey() ? '操作员令牌已设置，点击修改' : '设置操作员令牌'} title={getControlKey() ? '操作员令牌已设置' : '设置操作员令牌'}><Key size={16} aria-hidden="true" /><span>{getControlKey() ? '令牌已设置' : '操作员令牌'}</span></button>}<button className="search-trigger" ref={searchTrigger} onClick={openSearch} aria-label="搜索页面"><MagnifyingGlass size={17} /><span>快速前往</span><kbd><Command size={12} /> K</kbd></button><span className="team-avatar" title="三人协作团队">AG</span></div></header>
        <AnimatePresence mode="wait" initial={false}><motion.div className="route-view" id="page-content" key={location.pathname.startsWith('/runs') ? '/runs' : location.pathname} initial={{ opacity: 0, y: reduce ? 0 : 12 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: reduce ? 0 : -6 }} transition={{ duration: reduce ? 0 : .22 }}>{outlet}</motion.div></AnimatePresence>
        <footer className="app-footer"><span>AgentGuard 智测盾</span><span>测试有依据，改进有方向。</span></footer>
      </main>
      {assistantReady && <Suspense fallback={null}><XiaoAnPanel hideLauncher={isWorkbench} /></Suspense>}
    </div>
    <AnimatePresence>{searchOpen && <motion.div className="command-backdrop" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={() => setSearchOpen(false)}><motion.div ref={dialog} className="command-panel" role="dialog" aria-modal="true" aria-labelledby="search-title" initial={{ opacity: 0, y: reduce ? 0 : -12, scale: reduce ? 1 : .97 }} animate={{ opacity: 1, y: 0, scale: 1 }} onClick={e => e.stopPropagation()}><div className="command-search"><MagnifyingGlass size={23} /><label className="sr-only" id="search-title" htmlFor="command-query">搜索页面</label><input id="command-query" value={query} onChange={e => setQuery(e.target.value)} placeholder="你想前往哪里？" /><button className="icon-button" aria-label="关闭搜索" onClick={() => setSearchOpen(false)}><X size={18} /></button></div><div className="command-results">{SEARCH_ENTRIES.filter(n => `${n.label}${n.hint}`.toLowerCase().includes(query.toLowerCase())).map(n => <button key={n.to} onClick={() => { navigate(n.to); setSearchOpen(false) }}><n.icon size={21} /><span><strong>{n.label}</strong><small>{n.hint}</small></span><CaretRight size={15} /></button>)}{!SEARCH_ENTRIES.some(n => `${n.label}${n.hint}`.toLowerCase().includes(query.toLowerCase())) && <p className="state-desc">没有匹配页面，请试试“测试”或“报告”。</p>}</div><div className="command-foot"><span>Tab 选择，Enter 打开</span><span>Esc 关闭</span></div></motion.div></motion.div>}</AnimatePresence>
    <AnimatePresence>{keyOpen && !USE_MOCK && <motion.div className="command-backdrop" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={() => setKeyOpen(false)}><motion.div className="command-panel key-panel" role="dialog" aria-modal="true" aria-labelledby="key-title" initial={{ opacity: 0, y: reduce ? 0 : -12, scale: reduce ? 1 : .97 }} animate={{ opacity: 1, y: 0, scale: 1 }} onClick={e => e.stopPropagation()}><div className="command-search"><Key size={22} aria-hidden="true" /><label className="sr-only" id="key-title" htmlFor="control-key-input">操作员令牌</label><input id="control-key-input" type="password" autoComplete="off" value={keyDraft} onChange={e => setKeyDraft(e.target.value)} placeholder="输入后端 AGENTGUARD_WRITE_TOKEN" autoFocus /><button type="button" className="icon-button" aria-label="关闭令牌设置" onClick={() => setKeyOpen(false)}><X size={18} /></button></div><div className="key-panel-body"><p className="page-desc">当后端要求操作员令牌时，在这里填写即可解锁写操作与私有证据查看。令牌只保存在本标签页会话中，不会写入项目文件。</p><div className="key-panel-actions"><button type="button" className="btn btn-primary" disabled={!keyDraft.trim()} onClick={() => { setControlKey(keyDraft); window.location.reload() }}>保存并刷新</button>{getControlKey() && <button type="button" className="btn" onClick={() => { setControlKey(''); window.location.reload() }}>清除令牌</button>}</div></div></motion.div></motion.div>}</AnimatePresence>
    </MotionConfig>
  )
}
