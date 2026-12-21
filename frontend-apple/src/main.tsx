import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import App from './App'
import { ensureMockReady, USE_MOCK } from './api/runtime'
import './tokens.css'

const routerBase = import.meta.env.BASE_URL.replace(/\/$/, '') || '/'

function isWelcomeRoute(): boolean {
  if (typeof window === 'undefined') return false
  let pathname = window.location.pathname
  if (routerBase !== '/' && pathname.startsWith(routerBase)) {
    pathname = pathname.slice(routerBase.length) || '/'
  }
  const normalized = pathname.replace(/\/+$/, '') || '/'
  return normalized === '/' || normalized === '/welcome'
}

// 直接访问内页时立刻在后台并行启动 MSW，不阻塞 React 挂载；
// 访问首页时不抢占首屏带宽，改由 App.tsx 在首屏稳定后静默预热。
if (USE_MOCK && !isWelcomeRoute()) {
  void ensureMockReady()
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter basename={routerBase}>
      <App />
    </BrowserRouter>
  </StrictMode>,
)
