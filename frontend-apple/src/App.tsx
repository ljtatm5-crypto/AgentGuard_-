import { lazy, Suspense, useEffect } from 'react'
import type { ReactNode } from 'react'
import { Navigate, Route, Routes, useLocation } from 'react-router-dom'
import WelcomePage from '@/pages/WelcomePage'
import { prefetchMockWorker, warmUpBackend } from '@/api/runtime'

const AppLayout = lazy(() => import('@/layouts/AppLayout'))
const WorkbenchPage = lazy(() => import('@/pages/WorkbenchPage'))
const SuitesPage = lazy(() => import('@/pages/SuitesPage'))
const RunsPage = lazy(() => import('@/pages/RunsPage'))
const FindingsPage = lazy(() => import('@/pages/FindingsPage'))
const ReportsPage = lazy(() => import('@/pages/ReportsPage'))
const GuidePage = lazy(() => import('@/pages/GuidePage'))
const NotFoundPage = lazy(() => import('@/pages/NotFoundPage'))

function shellFallback() {
  return (
    <div className="boot-shell" role="status" aria-live="polite">
      <div className="boot-brand">
        <span className="boot-mark">AG</span>
        <span className="boot-copy">
          <strong>AgentGuard 智测盾</strong>
          <small>正在载入安全工作台…</small>
        </span>
      </div>
      <span className="boot-progress" aria-hidden="true" />
    </div>
  )
}

function page(node: ReactNode) {
  return (
    <Suspense fallback={<div className="panel route-loading"><span className="skeleton-line skeleton-wide" /><span className="skeleton-line" /></div>}>
      {node}
    </Suspense>
  )
}

/** 停留在首页时，待首屏完全就绪后在浏览器空闲时段静默预热工作台资源；后端健康预热仅 ~200B 可更早触发。 */
function WelcomePrewarmer() {
  const { pathname } = useLocation()
  useEffect(() => {
    const normalized = pathname.replace(/\/+$/, '') || '/'
    if (normalized !== '/' && normalized !== '/welcome') return
    let cancelled = false
    const backendTimer = window.setTimeout(() => {
      if (!cancelled) warmUpBackend()
    }, 350)
    let idleTimer: number | null = null
    const startBundlePrewarm = () => {
      idleTimer = window.setTimeout(() => {
        if (cancelled) return
        prefetchMockWorker()
        void import('@/layouts/AppLayout')
        void import('@/pages/WorkbenchPage')
      }, 1600)
    }
    if (document.readyState === 'complete') {
      startBundlePrewarm()
    } else {
      window.addEventListener('load', startBundlePrewarm, { once: true })
    }
    return () => {
      cancelled = true
      window.clearTimeout(backendTimer)
      if (idleTimer !== null) window.clearTimeout(idleTimer)
      window.removeEventListener('load', startBundlePrewarm)
    }
  }, [pathname])
  return null
}

export default function App() {
  return (
    <>
      <WelcomePrewarmer />
      <Routes>
        <Route path="/" element={<WelcomePage />} />
        <Route path="/welcome" element={<WelcomePage />} />
        <Route element={<Suspense fallback={shellFallback()}><AppLayout /></Suspense>}>
          <Route path="/workbench" element={page(<WorkbenchPage />)} />
          <Route path="/test-suites" element={page(<SuitesPage />)} />
          <Route path="/suites" element={<Navigate to="/test-suites" replace />} />
          {/* 同一路由承载列表与详情，打开/收起详情时页面不重新挂载，避免列表重载造成跳动 */}
          <Route path="/runs/:runId?" element={page(<RunsPage />)} />
          <Route path="/guide" element={page(<GuidePage />)} />
          <Route path="/findings" element={page(<FindingsPage />)} />
          <Route path="/reports" element={page(<ReportsPage />)} />
          <Route path="*" element={page(<NotFoundPage />)} />
        </Route>
      </Routes>
    </>
  )
}
