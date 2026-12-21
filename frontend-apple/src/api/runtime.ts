/**
 * 运行时环境与非阻塞预热工具（零第三方依赖，避免把 zod / msw 拉入首页首屏包）。
 */

export const USE_MOCK = import.meta.env.VITE_USE_MOCK !== 'false'
export const API_BASE = (import.meta.env.VITE_API_BASE ?? '').replace(/\/$/, '')

let mockReadyPromise: Promise<void> | null = null
let backendWarmed = false

/**
 * 幂等启动 MSW（仅在浏览器 + Mock 模式下生效）。
 * 首页渲染不再阻塞等待此方法；首次发起 API 请求时由 client.ts 自动 await。
 */
export function ensureMockReady(): Promise<void> {
  if (!USE_MOCK || typeof window === 'undefined') {
    return Promise.resolve()
  }
  if (!mockReadyPromise) {
    mockReadyPromise = import('../mock/browser')
      .then(({ worker }) =>
        worker.start({
          onUnhandledRequest: 'warn',
          quiet: true,
          serviceWorker: { url: `${import.meta.env.BASE_URL}mockServiceWorker.js` },
        }),
      )
      .then(() => undefined)
      .catch((error) => {
        // The shell must remain visible even when a browser blocks service workers.
        console.error('Mock service worker failed to start', error)
      })
  }
  return mockReadyPromise
}

/** 后台静默预热 MSW，不阻塞主线程与首屏绘制。 */
export function prefetchMockWorker(): void {
  if (!USE_MOCK || typeof window === 'undefined') return
  void ensureMockReady()
}

/**
 * 在真实后端模式（如 Vercel Serverless + Neon）下，
 * 停留首页时静默唤醒 /healthz，缓解进入工作台后的首次冷启动延迟。
 */
export function warmUpBackend(): void {
  if (USE_MOCK || backendWarmed || typeof window === 'undefined' || !API_BASE) return
  backendWarmed = true
  const controller = new AbortController()
  const timer = window.setTimeout(() => controller.abort(), 12_000)
  void fetch(`${API_BASE}/healthz`, {
    method: 'GET',
    mode: 'cors',
    cache: 'no-store',
    signal: controller.signal,
  })
    .catch(() => undefined)
    .finally(() => window.clearTimeout(timer))
}
