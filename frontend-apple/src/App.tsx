import { lazy, Suspense } from 'react'
import type { ReactNode } from 'react'
import { Navigate, Route, Routes } from 'react-router-dom'
import AppLayout from '@/layouts/AppLayout'

const WelcomePage = lazy(() => import('@/pages/WelcomePage'))
const WorkbenchPage = lazy(() => import('@/pages/WorkbenchPage'))
const SuitesPage = lazy(() => import('@/pages/SuitesPage'))
const RunsPage = lazy(() => import('@/pages/RunsPage'))
const FindingsPage = lazy(() => import('@/pages/FindingsPage'))
const ReportsPage = lazy(() => import('@/pages/ReportsPage'))
const GuidePage = lazy(() => import('@/pages/GuidePage'))
const NotFoundPage = lazy(() => import('@/pages/NotFoundPage'))

function welcomePage(node: ReactNode) {
  return (
    <Suspense fallback={<div style={{ minHeight: '100dvh', background: '#05070b' }} aria-hidden="true" />}>
      {node}
    </Suspense>
  )
}

function page(node: ReactNode) {
  return (
    <Suspense fallback={<div className="panel route-loading"><span className="skeleton-line skeleton-wide" /><span className="skeleton-line" /></div>}>
      {node}
    </Suspense>
  )
}

export default function App() {
  return (
    <Routes>
      <Route path="/" element={welcomePage(<WelcomePage />)} />
      <Route path="/welcome" element={welcomePage(<WelcomePage />)} />
      <Route element={<AppLayout />}>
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
  )
}
