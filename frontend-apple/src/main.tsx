import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import App from './App'
import { USE_MOCK } from './api/client'
import './tokens.css'
import './aurora.css'
import './workspaces.css'
import './trace-controls.css'
import './xiaoan.css'
import './workbench.css'
import './journey.css'
import './desktop-premium.css'
import './liquid-glass.css'
import './liquid-glass-pages.css'
import './soft-bento.css'

const routerBase = import.meta.env.BASE_URL.replace(/\/$/, '') || '/'

async function bootstrap() {
  if (USE_MOCK) {
    try {
      const { worker } = await import('./mock/browser')
      await worker.start({
        onUnhandledRequest: 'warn',
        quiet: true,
        serviceWorker: { url: `${import.meta.env.BASE_URL}mockServiceWorker.js` },
      })
    } catch (error) {
      // The shell must remain visible even when a browser blocks service workers.
      console.error('Mock service worker failed to start', error)
    }
  }
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <BrowserRouter basename={routerBase}>
        <App />
      </BrowserRouter>
    </StrictMode>,
  )
}

void bootstrap()

