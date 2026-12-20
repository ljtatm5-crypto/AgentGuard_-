import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, devices } from '@playwright/test'

const apiMode = process.env.VITE_USE_MOCK === 'false'
if (apiMode) {
  // 真实 API 门禁始终使用 test 环境与独立临时 SQLite，绝不连接开发者的真实数据库。
  process.env.AGENTGUARD_ENVIRONMENT = 'test'
  process.env.AGENTGUARD_ALLOW_ANONYMOUS_WRITES = 'true'
  process.env.AGENTGUARD_LLM_ENABLED = 'false'
  process.env.AGENTGUARD_XIAOAN_LLM_ENABLED = 'false'
  process.env.AGENTGUARD_XIAOAN_EMBEDDING_URL = ''
  process.env.AGENTGUARD_XIAOAN_EMBEDDING_MODEL = ''
  process.env.AGENTGUARD_XIAOAN_EMBEDDING_API_KEY_ENV = ''
  process.env.AGENTGUARD_WRITE_TOKEN = ''
  process.env.AGENTGUARD_DB_AUTO_CREATE = 'true'
  let testDb = process.env.AGENTGUARD_TEST_DATABASE_URL
  if (testDb) {
    const isTempSqlite = testDb.startsWith('sqlite:///')
      && (testDb.includes('agentguard-api-') || testDb.includes('agentguard-playwright-'))
    if (!isTempSqlite) {
      throw new Error('API tests only allow a temporary SQLite database created by the test runner (agentguard-api-*/agentguard-playwright-*)')
    }
  } else {
    const dir = mkdtempSync(join(tmpdir(), 'agentguard-playwright-'))
    testDb = `sqlite:///${join(dir, 'api-test.db').replace(/\\/g, '/')}`
    process.env.AGENTGUARD_TEST_DATABASE_URL = testDb
  }
  process.env.AGENTGUARD_DATABASE_URL = testDb
}

const backendDir = fileURLToPath(new URL('../backend', import.meta.url))
const frontendDir = fileURLToPath(new URL('.', import.meta.url))
const winPython = join(backendDir, '.venv', 'Scripts', 'python.exe')
const posixPython = join(backendDir, '.venv', 'bin', 'python')
const python = process.env.AGENTGUARD_TEST_PYTHON
  ?? (existsSync(winPython) ? winPython : existsSync(posixPython) ? posixPython : 'python')
const port = process.env.PLAYWRIGHT_PORT ?? '5173'
const reuseExistingServer = !apiMode && process.env.PLAYWRIGHT_ISOLATED !== '1' && !process.env.CI

// 优先用本机已安装的 Google Chrome（可用 CHROME_PATH 覆盖），找不到才回退 Playwright 自带 Chromium，
// 这样本机无需执行 npx playwright install 下载浏览器；Chrome 装在非默认目录（如 D:\chrome）也能识别。
const chromeCandidates = [
  process.env.CHROME_PATH,
  'D:\\chrome\\Application\\chrome.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
]
const systemChrome = chromeCandidates.find((p) => !!p && existsSync(p))

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  workers: process.env.CI ? 2 : 4,
  forbidOnly: !!process.env.CI,
  // 不使用重试掩盖不稳定测试；CI 失败应暴露真实问题。
  retries: 0,
  reporter: 'list',
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    trace: 'retain-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        ...(systemChrome ? { launchOptions: { executablePath: systemChrome } } : {}),
      },
    },
  ],
  webServer: apiMode
    ? [
        {
          command: `"${python}" -m uvicorn app.main:app --host 127.0.0.1 --port 8000`,
          cwd: backendDir,
          url: 'http://127.0.0.1:8000/healthz',
          reuseExistingServer,
          timeout: 120_000,
        },
        {
          command: `npm run dev -- --host 127.0.0.1 --port ${port}`,
          cwd: frontendDir,
          url: `http://127.0.0.1:${port}`,
          reuseExistingServer,
          timeout: 120_000,
        },
      ]
    : {
        command: `npm run dev -- --host 127.0.0.1 --port ${port}`,
        cwd: frontendDir,
        url: `http://127.0.0.1:${port}`,
        reuseExistingServer,
        timeout: 120_000,
      },
})
