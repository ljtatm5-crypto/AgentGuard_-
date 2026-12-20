/**
 * 跨平台测试启动器
 * ---------------------------------------------------------------
 * 原先只有 PowerShell 脚本（scripts/test-*.ps1），在 macOS / Linux 或受限执行策略下
 * 无法直接复现。这里用 Node 设置环境变量再拉起 Playwright，Windows / macOS / Linux 一致。
 *
 *   node scripts/run-tests.mjs smoke
 *   node scripts/run-tests.mjs api
 *   node scripts/run-tests.mjs screenshots
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const playwrightCli = require.resolve('@playwright/test/cli')

const PRESETS = {
  // 完整 Mock 门禁：路由、主流程、页面细节、视觉系统、本轮新增项、响应式
  smoke: {
    env: { VITE_USE_MOCK: 'true', PLAYWRIGHT_PORT: '5180', PLAYWRIGHT_ISOLATED: '1' },
    specs: [
      'e2e/c-completion.spec.ts',
      'e2e/responsive.spec.ts',
      'e2e/closure.spec.ts',
    ],
  },
  // 真实 API 契约：强制独立临时 SQLite 数据库，禁止继承真实数据库/真实模型配置。
  api: {
    env: {
      VITE_USE_MOCK: 'false',
      PLAYWRIGHT_PORT: '5182',
      PLAYWRIGHT_ISOLATED: '1',
      AGENTGUARD_ENVIRONMENT: 'test',
      AGENTGUARD_ALLOW_ANONYMOUS_WRITES: 'true',
      AGENTGUARD_LLM_ENABLED: 'false',
      AGENTGUARD_XIAOAN_LLM_ENABLED: 'false',
      AGENTGUARD_XIAOAN_EMBEDDING_URL: '',
      AGENTGUARD_XIAOAN_EMBEDDING_MODEL: '',
      AGENTGUARD_XIAOAN_EMBEDDING_API_KEY_ENV: '',
      AGENTGUARD_WRITE_TOKEN: '',
      AGENTGUARD_DB_AUTO_CREATE: 'true',
    },
    specs: ['e2e/api.spec.ts'],
  },
  // 当前工作区截图
  screenshots: {
    env: { VITE_USE_MOCK: 'true', PLAYWRIGHT_PORT: '5181', PLAYWRIGHT_ISOLATED: '1' },
    specs: ['e2e/screenshots.spec.ts'],
  },
}

const presetName = process.argv[2] ?? 'smoke'
const preset = PRESETS[presetName]

if (!preset) {
  console.error(`未知的测试预设：${presetName}（可选：${Object.keys(PRESETS).join(' / ')}）`)
  process.exit(1)
}

// 任何预设测试文件缺失都必须失败，不能静默跳过导致“假通过”。
const missing = preset.specs.filter((spec) => !existsSync(spec))
if (missing.length > 0) {
  console.error(`预设 ${presetName} 缺少必需测试文件：${missing.join('、')}`)
  process.exit(1)
}

let tempDir = null
let cleaned = false
const env = { ...process.env, ...preset.env }
if (presetName === 'api') {
  tempDir = mkdtempSync(join(tmpdir(), 'agentguard-api-'))
  const dbPath = join(tempDir, 'api-test.db').replace(/\\/g, '/')
  env.AGENTGUARD_TEST_DATABASE_URL = `sqlite:///${dbPath}`
  env.AGENTGUARD_DATABASE_URL = env.AGENTGUARD_TEST_DATABASE_URL
}
function cleanup() {
  if (!tempDir || cleaned) return
  cleaned = true
  try { rmSync(tempDir, { recursive: true, force: true }) } catch { /* best-effort temp cleanup */ }
}

// 可选：指定 Playwright 配置（例如浏览器二进制受限时改用 playwright.local.config.ts）
const configArgs = process.env.PLAYWRIGHT_CONFIG ? ['-c', process.env.PLAYWRIGHT_CONFIG] : []
const child = spawn(process.execPath, [playwrightCli, 'test', ...configArgs, ...preset.specs], {
  stdio: 'inherit',
  env,
})

child.on('exit', (code) => { cleanup(); process.exit(code ?? 1) })
child.on('error', (error) => { cleanup(); console.error('启动 Playwright 失败：', error.message); process.exit(1) })
process.on('SIGINT', () => { cleanup(); process.exit(130) })
process.on('SIGTERM', () => { cleanup(); process.exit(143) })
