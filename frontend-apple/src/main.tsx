import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import App from './App'
import { USE_MOCK, setMockRuntimeReady } from './api/client'
import './tokens.css'
import './aurora.css'
import './workspaces.css'
import './trace-controls.css'
import './xiaoan.css'

const routerBase = import.meta.env.BASE_URL.replace(/\/$/, '') || '/'

const bootStarted = performance.now()
const mockReady = USE_MOCK
  ? import('./mock/browser').then(async ({ worker }) => {
      await worker.start({
        onUnhandledRequest: 'warn',
        quiet: true,
        serviceWorker: { url: `${import.meta.env.BASE_URL}mockServiceWorker.js` },
      })
    }).catch((error) => {
      // The shell must remain visible even when a browser blocks service workers.
      console.error('Mock service worker failed to start', error)
    })
  : Promise.resolve()

if (USE_MOCK) setMockRuntimeReady(mockReady)

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter basename={routerBase}>
      <App />
    </BrowserRouter>
  </StrictMode>,
)

requestAnimationFrame(() => {
  const bootMs = Math.round(performance.now() - bootStarted)
  ;(window as Window & { __AGENTGUARD_BOOT_MS__?: number }).__AGENTGUARD_BOOT_MS__ = bootMs
  performance.mark('agentguard:shell-rendered')
})

void mockReady
