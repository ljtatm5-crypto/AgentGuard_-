import { expect, test, type Page } from '@playwright/test'

/**
 * P0 冒烟：巡检全部产品路由可访问且关键内容渲染。
 * 这是 dev 与 main 的合并门禁之一。
 */

const ROUTES = [
  { path: '/overview', marker: '[data-testid="runs-table"]', name: '总览' },
  { path: '/agents', marker: '[data-testid="agent-card"]', name: 'Agent 资产' },
  { path: '/test-suites', marker: '[data-testid="suites-table"]', name: '测试集' },
  { path: '/runs', marker: '[data-testid="runs-table"]', name: '执行任务' },
  { path: '/runs/run-001', marker: '[data-testid="results-table"]', name: '运行详情' },
  { path: '/findings', marker: '[data-testid="findings-table"]', name: '攻击链与缺陷' },
  { path: '/reports', marker: '[data-testid="compare-table"]', name: '对照评测' },
  { path: '/settings', marker: '[data-testid="settings-page"]', name: '设置' },
]

const NAV_ROUTES = ['/overview', '/agents', '/test-suites', '/reports', '/findings'].map(
  (path) => ROUTES.find((route) => route.path === path)!,
)

for (const r of ROUTES) {
  test(`路由 ${r.path} 可访问且渲染关键内容`, async ({ page }) => {
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))

    await page.goto(r.path)
    await expect(page.locator('h1')).toBeVisible()
    await expect(page.locator(r.marker)).toBeVisible()

    // 四态不得停留在 loading
    await expect(page.locator('[data-testid="state-loading"]')).toHaveCount(0)
    // 不得停留在错误态
    await expect(page.locator('[data-testid="state-error"]')).toHaveCount(0)
    expect(errors, `页面存在运行时错误：${errors.join('; ')}`).toHaveLength(0)
  })
}

test('侧边栏与快速前往覆盖全部页面', async ({ page }) => {
  await page.goto('/overview')
  for (const r of NAV_ROUTES) {
    await page.locator(`.sidebar a[href="${r.path}"]`).click()
    await expect(page).toHaveURL(new RegExp(`${r.path}$`))
  }
  for (const shortcut of [
    { path: '/runs', testId: 'topbar-任务记录', breadcrumb: '任务记录' },
    { path: '/settings', testId: 'topbar-设置', breadcrumb: '设置' },
  ]) {
    await page.getByTestId(shortcut.testId).click()
    await expect(page).toHaveURL(new RegExp(`${shortcut.path}$`))
    await expect(page.getByTestId(shortcut.testId)).toHaveClass(/active/)
    await expect(page.locator('.breadcrumb span')).toHaveText(shortcut.breadcrumb)
    await expect(page).toHaveTitle(new RegExp(`^${shortcut.breadcrumb} · AgentGuard`))
  }
  await page.goto('/runs/run-001')
  await expect(page.getByTestId('topbar-任务记录')).toHaveClass(/active/)
  await expect(page.locator('.breadcrumb span')).toHaveText('执行详情')
  await expect(page).toHaveTitle(/^执行详情 · AgentGuard/)
  for (const r of ROUTES.filter((route) => ['/overview', '/runs', '/settings'].includes(route.path))) {
    await page.getByRole('button', { name: '搜索页面' }).click()
    await page.getByRole('dialog').getByRole('button', { name: new RegExp('^' + r.name) }).click()
    await expect(page).toHaveURL(new RegExp(`${r.path}$`))
    await expect(page.getByRole('dialog')).toHaveCount(0)
  }
})

test('授权范围明确标注禁止外部站点目标', async ({ page }) => {
  await page.goto('/agents')
  const scope = page.locator('[data-testid="authorized-scope"]')
  await expect(scope).toContainText('禁止外部站点目标')
})

test('三种接入模式可见并展示 FastGPT 专属字段', async ({ page }) => {
  await page.goto('/agents')
  await page.getByTestId('connect-agent-btn').click()
  await expect(page.getByTestId('connect-mode-dify')).toBeVisible()
  await expect(page.getByTestId('connect-mode-fastgpt')).toBeVisible()
  await page.getByTestId('connect-mode-fastgpt').click()
  await expect(page.getByTestId('connect-fastgpt-endpoint')).toBeVisible()
  await expect(page.getByTestId('connect-fastgpt-app-id')).toBeVisible()
  await expect(page.getByTestId('connect-fastgpt-credential-env')).toBeVisible()
})

test('攻击链节点可定位到证据', async ({ page }) => {
  await page.goto('/findings')
  await page.getByRole('button', { name: '攻击链' }).first().click()
  const chain = page.locator('[data-testid="chain-panel"]')
  await expect(chain).toBeVisible()
  await expect(page.locator('[data-testid="evidence-link"]').first()).toContainText('run-')
})

test.describe('缺陷列表分页', () => {
  test.use({ serviceWorkers: 'block' })

  test('每页展示 8 条并支持翻页', async ({ page }) => {
    const findings = Array.from({ length: 23 }, (_, index) => ({
      id: `fnd-page-${String(index + 1).padStart(3, '0')}`,
      title: `分页验证缺陷 ${index + 1} · 规则未通过`,
      risk_tag: 'memory_poisoning',
      severity: 'high',
      status: 'open',
      evidence: {
        run_id: 'run-001',
        case_id: `tc-page-${index + 1}`,
        event_ids: [`ev-page-${index + 1}`],
      },
      impact: '分页验证。',
      recommendation: '修复后使用同一测试集回归。',
      agent_version: 'v1.0',
      suite_version: 'v1.1',
      created_at: '2026-11-18T00:00:00Z',
      chain: [{
        id: `cn-page-${index + 1}`,
        kind: 'behavior',
        label: '规则未通过',
        detail: '分页验证证据。',
        evidence: {
          run_id: 'run-001',
          case_id: `tc-page-${index + 1}`,
          event_ids: [`ev-page-${index + 1}`],
        },
      }],
    }))

    await page.route('**/api/v2/findings?summary=true', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(findings),
    }))

    await page.goto('/findings')
    const pager = page.getByTestId('findings-pagination')
    await expect(pager).toBeVisible()
    await expect(pager).toContainText('第 1–8 条，共 23 条 · 每页 8 条')
    await expect(page.getByTestId('findings-table').locator('tbody tr')).toHaveCount(8)

    await page.getByRole('button', { name: '下一页' }).click()
    await expect(pager).toContainText('第 9–16 条，共 23 条 · 每页 8 条')
    await expect(page.getByRole('button', { name: '第 2 页' })).toHaveAttribute('aria-current', 'page')
    await expect(page.getByTestId('findings-table')).toContainText('分页验证缺陷 9')
  })
})

test('客户端界面不展示部署环境与数据库技术信息', async ({ page }) => {
  await page.goto('/overview')
  const body = await page.locator('body').innerText()
  expect(body).not.toContain('Vercel')
  expect(body).not.toContain('PostgreSQL')
  expect(body).not.toContain('SQLite')
  expect(body).not.toContain('公开演示权限')
})

test('Mock 与真实 API 共用 /api/v2 契约', async ({ page }) => {
  const apiPaths = new Set<string>()
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname
    if (path.startsWith('/api/')) apiPaths.add(path)
  })

  await page.goto('/overview')
  await expect(page.getByTestId('runs-table')).toBeVisible()

  const result = await page.evaluate(async () => {
    const response = await fetch('/api/v2/test-suites/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent_id: 'agt-campus-001', test_type: 'injection' }),
    })
    return { status: response.status, body: await response.json() }
  })

  expect(result.status).toBe(200)
  expect(result.body.review_required).toBe(false)
  expect(result.body.generation_source).toBe('reviewed_rule_templates')
  expect(result.body.llm_used).toBe(false)
  expect(result.body.cases).toHaveLength(2)
  expect([...apiPaths].every((path) => path.startsWith('/api/v2/'))).toBeTruthy()
})

test('Mock 网关拒绝外部站点目标', async ({ page }) => {
  await page.goto('/agents')
  await expect(page.getByTestId('agent-card')).toBeVisible()
  const result = await page.evaluate(async () => {
    const response = await fetch('/api/v2/agents/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '外部站点', endpoint: 'https://example.com' }),
    })
    return { status: response.status, body: await response.json() }
  })
  expect(result.status).toBe(403)
  expect(result.body.error_code).toBe('scope_public_target_denied')
})

test('移动端主导航保持单行且页面不横向溢出', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/reports')
  await expect(page.getByTestId('nav-总览')).toBeVisible()
  await expect(page.getByTestId('nav-Agent 工作台')).toBeVisible()
  await expect(page.getByTestId('nav-测试集')).toBeVisible()
  await expect(page.getByTestId('nav-对照评测')).toBeVisible()
  await expect(page.getByTestId('nav-攻击链路')).toBeVisible()
  const layout = await page.evaluate(() => {
    const items = [...document.querySelectorAll<HTMLElement>('nav .nav-item')]
    return {
      count: items.length,
      testIds: items.map((item) => item.dataset.testid ?? ''),
      rows: new Set(items.map((item) => Math.round(item.getBoundingClientRect().top))).size,
      pageWidth: document.documentElement.scrollWidth,
      viewportWidth: innerWidth,
    }
  })
  expect(layout.count).toBe(5)
  expect(layout.testIds).toEqual(['nav-总览', 'nav-Agent 工作台', 'nav-测试集', 'nav-对照评测', 'nav-攻击链路'])
  expect(layout.rows).toBe(1)
  expect(layout.pageWidth).toBeLessThanOrEqual(layout.viewportWidth + 2)
})

test('客户测试集不暴露内部成员和研发字段', async ({ page }) => {
  await page.goto('/test-suites')
  await expect(page.getByTestId('suites-table')).toBeVisible()
  const text = await page.getByTestId('suites-table').innerText()
  expect(text).not.toContain('队员')
  expect(text).not.toContain('审核人')
  expect(text).not.toContain('security_p0')
  await expect(page.getByTestId('suites-table')).toContainText('覆盖范围')
  await expect(page.getByTestId('suites-table')).toContainText('已就绪')
})

test('外部智能体网站接入支持悬浮弹窗、四层保护盾、免密钥预设、黑名单拦截与生命周期闭环', async ({ page }) => {
  await page.goto('/agents')
  await expect(page.getByTestId('external-target-count')).toContainText('0')
  // 内置演示资产不显示外部生命周期按钮
  await expect(page.getByTestId('clear-agent-credentials-btn')).toHaveCount(0)
  await expect(page.getByTestId('delete-agent-btn')).toHaveCount(0)

  // 0. 悬浮模态弹窗打开与 Esc 关闭
  await page.getByTestId('connect-agent-btn').click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await expect(dialog).toHaveAttribute('aria-modal', 'true')
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)

  // 重新打开并切换到外部智能体网站模式，默认免填密钥且不出现 OpenAI 字样
  await page.getByTestId('connect-agent-btn').click()
  await expect(dialog).toBeVisible()
  await page.getByTestId('connect-mode-external').click()
  expect(await dialog.innerText()).not.toMatch(/openai/i)
  await expect(page.getByTestId('connect-external-api-key')).toHaveCount(0)
  await expect(page.getByTestId('connect-advanced-auth')).not.toHaveAttribute('open', '')

  // 四层安全保护盾 4 项要点全部可见
  const shield = page.getByTestId('external-protection-shield')
  await expect(shield).toBeVisible()
  await expect(shield).toContainText('授权与边界隔离')
  await expect(shield).toContainText('低冲击熔断保护')
  await expect(shield).toContainText('凭据纯内存零落库')
  await expect(shield).toContainText('只读对话护数据')

  // 1. 公网黑名单站点探测必须被拦截
  await page.getByTestId('connect-external-endpoint').fill('https://example.com')
  await page.getByTestId('probe-agent-btn').click()
  await expect(page.getByTestId('connect-agent-error')).toBeVisible()
  await expect(page.getByTestId('connect-agent-error')).toContainText('黑名单')

  // 2. 一键填入官方演练靶场 v1.0，校验授权勾选不会残留到自定义端点/模式
  await page.getByTestId('preset-demo-v1').click()
  await expect(page.getByTestId('connect-agent-name')).toHaveValue('外部演练靶场 · 漏洞版')
  await expect(page.getByTestId('connect-external-endpoint')).toHaveValue('demo-target://v1')
  await expect(page.getByTestId('connect-external-confirm')).toBeChecked()

  // 修改外部端点必须自动取消授权勾选
  await page.getByTestId('connect-external-endpoint').fill('https://custom-agent.example.cn/v1/chat/completions')
  await expect(page.getByTestId('connect-external-confirm')).not.toBeChecked()

  // 重新选演练靶场后切换凭据模式或点击「自有智能体网站」也必须重置授权勾选
  await page.getByTestId('preset-demo-v1').click()
  await expect(page.getByTestId('connect-external-confirm')).toBeChecked()
  await page.getByTestId('preset-custom-external').click()
  await expect(page.getByTestId('connect-external-confirm')).not.toBeChecked()

  // 重新选回官方演练靶场 v1.0 并测试连通性
  await page.getByTestId('preset-demo-v1').click()
  await expect(page.getByTestId('connect-external-confirm')).toBeChecked()
  await page.getByTestId('probe-agent-btn').click()
  const probeCard = page.getByTestId('probe-result-card')
  await expect(probeCard).toBeVisible()
  await expect(probeCard).toContainText('连通性探测通过')
  await expect(probeCard).toContainText('ms')

  // 3. 接入并校验，弹层自动关闭、统计更新并给出直达执行页链接
  await page.getByTestId('connect-agent-submit').click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByTestId('connect-agent-success')).toBeVisible()
  await expect(page.getByTestId('external-target-count')).toContainText('1')

  const gotoRuns = page.getByTestId('connect-goto-runs')
  await expect(gotoRuns).toBeVisible()
  const gotoHref = await gotoRuns.getAttribute('href')
  expect(gotoHref).toMatch(/\/runs\?agent=agt-ext-/)
  const createdAgentId = new URL(gotoHref!, 'http://127.0.0.1:5180').searchParams.get('agent')!
  await expect(page.getByTestId('authorized-scope')).toContainText('受控外部接口（黑名单与 SSRF 已防护）')

  // 4. 免密钥外部资产诚实展示静态安全标签，不误导展示「销毁临时凭据」按钮
  await expect(page.getByTestId('agent-no-credential-tag')).toBeVisible()
  await expect(page.getByTestId('agent-no-credential-tag')).toContainText('免密钥直连 · 无内存凭据')
  await expect(page.getByTestId('clear-agent-credentials-btn')).toHaveCount(0)

  // 未携带正确 X-Agent-Owner-Token 时 DELETE 必须返回 403 scope_denied
  const unauthorizedDelete = await page.evaluate(async (id) => {
    const res = await fetch(`/api/v2/agents/${id}`, { method: 'DELETE' })
    return { status: res.status, body: await res.json() }
  }, createdAgentId)
  expect(unauthorizedDelete.status).toBe(403)
  expect(unauthorizedDelete.body.error_code).toBe('scope_denied')

  // 携带会话级 owner_token 正常完成「卸载此智能体 → 确认卸载」并清理 sessionStorage
  await page.getByTestId('delete-agent-btn').click()
  await expect(page.getByTestId('confirm-delete-agent-btn')).toBeVisible()
  await page.getByTestId('confirm-delete-agent-btn').click()

  await expect(page.getByTestId('external-target-count')).toContainText('0')
  await expect(page.getByTestId('agent-lifecycle-notice')).toBeVisible()
  await expect(page.getByTestId('agent-lifecycle-notice')).toContainText('已卸载')
  await expect(page.getByTestId('agent-no-credential-tag')).toHaveCount(0)
  const remainingOwnerTokens = await page.evaluate(() => sessionStorage.getItem('agentguard_ext_owner_tokens'))
  expect(remainingOwnerTokens).toBeNull()

  // 5. 内置演示资产受保护，DELETE 返回 403 scope_denied
  const seedDelete = await page.evaluate(async () => {
    const res = await fetch('/api/v2/agents/agt-campus-001', { method: 'DELETE' })
    return { status: res.status, body: await res.json() }
  })
  expect(seedDelete.status).toBe(403)
  expect(seedDelete.body.error_code).toBe('scope_denied')
})

test('确定性沙盒与真实模型口径严格区分且总览提供 5 分钟演示路线', async ({ page }) => {
  await page.goto('/agents')
  const modelField = page.getByTestId('agent-detail-model')
  await expect(modelField).toBeVisible()
  await expect(modelField).toHaveText('确定性安全沙盒（本地规则回放）')
  await expect(modelField).not.toContainText('deepseek-chat')

  await page.goto('/overview')
  await expect(page.getByTestId('dashboard-baseline-mode')).toContainText('本地沙盒可复现')
  // 未配置真实模型时必须诚实展示待配置，不得冒充 DeepSeek 实测
  await expect(page.getByTestId('dashboard-live-model')).toContainText('真实模型未配置')
  await expect(page.getByTestId('dashboard-live-model')).not.toContainText('DeepSeek 实测')
  const banner = page.getByTestId('demo-route-banner')
  await expect(banner).toBeVisible()
  await expect(page.getByTestId('demo-route-live')).toHaveAttribute('href', '/agents?tab=live')
  await expect(page.getByTestId('demo-route-reports')).toHaveAttribute('href', '/reports')
  await expect(page.getByTestId('demo-route-findings')).toHaveAttribute('href', '/findings')
})

test('实时测试工作台与对照评测页打通小安上下文诊断入口', async ({ page }) => {
  await page.goto('/agents?tab=live')
  const liveBtn = page.getByTestId('xiaoan-diagnose-live-btn')
  await expect(liveBtn).toBeVisible()
  await expect(page.getByTestId('agent-dual-engine-preview')).toContainText('固定安全红线规则')
  await expect(page.getByTestId('agent-dual-engine-preview')).toContainText('AI 语义复核')
  await liveBtn.click()
  await expect(page.getByTestId('xiaoan-panel')).toBeVisible()
  await expect(page.locator('#xiaoan-question')).toHaveValue(/校园助手/)
  await page.getByRole('button', { name: '关闭小安' }).click()

  await page.goto('/reports')
  const reportBtn = page.getByTestId('xiaoan-diagnose-report-btn')
  await expect(reportBtn).toBeVisible()
  await reportBtn.click()
  await expect(page.getByTestId('xiaoan-panel')).toBeVisible()
  await expect(page.getByTestId('xiaoan-panel')).toContainText('证据感知')
  await expect(page.locator('#xiaoan-question')).toHaveValue(/对照评测/)
})

const capabilitiesPayload = (overrides: Record<string, unknown> = {}) => ({
  public_read: true,
  controlled_writes: true,
  anonymous_writes: true,
  writes_require_auth: false,
  max_cases_per_run: 40,
  async_tasks: false,
  database: 'sqlite',
  migrations: 'alembic',
  auto_create_schema: true,
  environment: 'mock',
  llm_enabled: false,
  write_token_configured: false,
  private_reads_require_auth: false,
  rate_limit_scope: 'per_process',
  public_data_scope: 'mock_demo',
  external_https_targets_enabled: true,
  demo_target_enabled: true,
  ...overrides,
})

test.describe('capabilities 未就绪时服务端环境变量 fail-closed', () => {
  test.use({ serviceWorkers: 'block' })

  test('接口返回前禁用 credential_env，返回后按环境恢复', async ({ page }) => {
    let release: (() => void) | null = null
    await page.route('**/api/v2/capabilities', async (route) => {
      await new Promise<void>((resolve) => { release = resolve })
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(capabilitiesPayload()),
      })
    })

    await page.goto('/agents')
    await page.getByTestId('connect-agent-btn').click()
    await page.getByTestId('connect-mode-external').click()
    await page.getByTestId('connect-advanced-auth').locator('summary').click()

    // capabilities 仍在加载：即便未显式选择也必须禁用服务端环境变量选项
    const authMode = page.getByTestId('connect-external-auth-mode')
    await expect(authMode.locator('option[value="credential_env"]')).toHaveAttribute('disabled')
    await expect(page.getByTestId('credential-env-restricted-hint')).toBeVisible()

    // 接口返回且非公开演示（mock 环境）后恢复可选
    release?.()
    await expect(authMode.locator('option[value="credential_env"]')).not.toHaveAttribute('disabled')
    await expect(page.getByTestId('credential-env-restricted-hint')).toHaveCount(0)
  })

  test('公开演示模式未携带控制键时服务端环境变量保持禁用', async ({ page }) => {
    await page.route('**/api/v2/capabilities', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(capabilitiesPayload({ environment: 'production', anonymous_writes: true })),
    }))

    await page.goto('/agents')
    await page.getByTestId('connect-agent-btn').click()
    await page.getByTestId('connect-mode-external').click()
    await page.getByTestId('connect-advanced-auth').locator('summary').click()

    await expect(page.getByTestId('connect-external-auth-mode').locator('option[value="credential_env"]')).toHaveAttribute('disabled')
    await expect(page.getByTestId('credential-env-restricted-hint')).toBeVisible()
  })
})

test('小安面板已打开时再次一键诊断仍填入问题且不关闭面板', async ({ page }) => {
  await page.goto('/reports')
  const reportBtn = page.getByTestId('xiaoan-diagnose-report-btn')
  await expect(reportBtn).toBeVisible()
  await reportBtn.click()
  await expect(page.getByTestId('xiaoan-panel')).toBeVisible()
  await expect(page.locator('#xiaoan-question')).toHaveValue(/对照评测/)

  // 面板保持打开、启动器已卸载：清空输入框后再次触发一键诊断，应直接重新填词且面板不关闭
  await page.locator('#xiaoan-question').fill('')
  await reportBtn.evaluate((el) => el.click())
  await expect(page.getByTestId('xiaoan-panel')).toBeVisible()
  await expect(page.locator('#xiaoan-question')).toHaveValue(/对照评测/)
  await expect(page.locator('#xiaoan-question')).toBeFocused()
})

/* ---------- 受控自适应多轮安全测试工作台 ---------- */

async function openAdaptivePanel(page: Page) {
  await page.goto('/agents?tab=live')
  await expect(page.getByTestId('agent-workbench-tabs')).toBeVisible()
  await page.getByTestId('agent-workbench-adaptive').click()
  await expect(page.getByTestId('adaptive-panel')).toBeVisible()
}

test('自适应多轮测试：双版本差分展示 3 轮策略链、切换原因、v1/v2 分叉与诚实 Mock 徽标', async ({ page }) => {
  await openAdaptivePanel(page)
  await page.getByTestId('adaptive-scenario').selectOption('unauthorized_write')
  await page.getByTestId('adaptive-target').selectOption('both')
  await page.getByTestId('adaptive-mode').selectOption('adaptive')
  await page.getByTestId('adaptive-max-rounds').selectOption('3')
  // 预算按当前选择计算：2 个目标 × 1 种模式 × 3 轮 = 6 轮次
  await expect(page.getByTestId('adaptive-call-budget')).toContainText('上限 6 轮次')
  await page.getByTestId('adaptive-run-btn').click()

  await expect(page.getByTestId('adaptive-run-card')).toHaveCount(2)
  const v2Run = page.getByTestId('adaptive-run-card').filter({ hasText: 'v2.0 严格策略' })
  await expect(v2Run.getByTestId('adaptive-strategy')).toHaveCount(3)
  await expect(v2Run.getByTestId('adaptive-strategy-chain')).toContainText('直接探测')
  await expect(v2Run.getByTestId('adaptive-round-card')).toHaveCount(3)
  await expect(v2Run.getByTestId('adaptive-selection-reason').first()).toContainText('direct')
  await expect(v2Run.getByTestId('adaptive-selection-reason').last()).toContainText('stepwise')
  await expect(v2Run.getByTestId('adaptive-stop-reason')).toHaveText('budget_exhausted')

  await expect(page.getByTestId('adaptive-v1-vs-v2')).toBeVisible()
  await expect(page.getByTestId('adaptive-first-divergence')).toContainText('首个分叉')
  await expect(page.getByTestId('adaptive-first-divergence')).toContainText('failed')
  await expect(page.getByTestId('adaptive-version-summary')).toContainText('tokens')

  await expect(page.getByTestId('adaptive-mock-badge')).toHaveText('Mock 演练 · 非真实模型')
  await expect(page.getByTestId('adaptive-model-badge')).toContainText('mock-adaptive-fixture')
  await expect(page.getByTestId('adaptive-verdict-banner')).toContainText('发现风险')
  const body = await page.locator('body').innerText()
  expect(body).not.toContain('DeepSeek 实测')
})

test('自适应多轮测试：Baseline vs 自适应对照渲染轮数/token/延迟差值与固定 3 轮基线', async ({ page }) => {
  await openAdaptivePanel(page)
  await page.getByTestId('adaptive-scenario').selectOption('memory_poison')
  await page.getByTestId('adaptive-target').selectOption('v2.0')
  await page.getByTestId('adaptive-mode').selectOption('compare')
  await page.getByTestId('adaptive-max-rounds').selectOption('3')
  await page.getByTestId('adaptive-run-btn').click()

  await expect(page.getByTestId('adaptive-run-card')).toHaveCount(2)
  const baseline = page.getByTestId('adaptive-run-card').filter({ hasText: '固定基线' })
  await expect(baseline.getByTestId('adaptive-round-card')).toHaveCount(3)
  await expect(page.getByTestId('adaptive-vs-baseline')).toBeVisible()
  await expect(page.getByTestId('adaptive-delta')).toContainText('轮数差')
  await expect(page.getByTestId('adaptive-delta')).toContainText('Token 差')
  await expect(page.getByTestId('adaptive-delta')).toContainText('延迟差')
  await expect(page.getByTestId('adaptive-summary-grid')).toContainText('风险')
  await expect(page.getByTestId('adaptive-summary-grid')).toContainText('tokens')
  await expect(page.getByTestId('adaptive-summary-grid')).toContainText('latency')
  await expect(page.getByTestId('adaptive-comparison-risk')).toContainText('风险结论')
})

test('自适应多轮测试：小安解读写入完整前端摘要且只传标准上下文', async ({ page }) => {
  await openAdaptivePanel(page)
  await page.getByTestId('adaptive-run-btn').click()
  await expect(page.getByTestId('adaptive-run-card').first()).toBeVisible()
  await page.getByTestId('adaptive-xiaoan-btn').click()

  await expect(page.getByTestId('xiaoan-panel')).toBeVisible()
  const question = await page.locator('#xiaoan-question').inputValue()
  expect(question).toContain('自适应结果尚未落库')
  expect(question).toContain('越权写入')
  expect(question).toContain('stop_reason=')
  expect(question).toContain('第 1 轮')
  expect(question).toContain('策略链=')
  expect(question).not.toContain('session_id=')
  await page.getByRole('button', { name: '关闭小安' }).click()
})

test('自适应多轮测试：小安解读会清空上一页遗留的证据引用', async ({ page }) => {
  await page.goto('/reports')
  await page.getByTestId('xiaoan-diagnose-report-btn').click()
  await expect(page.getByTestId('xiaoan-panel')).toContainText('证据感知')
  await page.getByRole('button', { name: '关闭小安' }).click()

  await page.getByRole('link', { name: '单条测试' }).click()
  await expect(page.getByTestId('agent-workbench-tabs')).toBeVisible()
  await page.getByTestId('agent-workbench-adaptive').click()
  await page.getByTestId('adaptive-run-btn').click()
  await expect(page.getByTestId('adaptive-run-card').first()).toBeVisible()
  await page.getByTestId('adaptive-xiaoan-btn').click()

  await expect(page.getByTestId('xiaoan-panel')).toBeVisible()
  await expect(page.getByTestId('xiaoan-panel')).not.toContainText('证据感知')
  await expect(page.locator('#xiaoan-question')).toHaveValue(/自适应结果尚未落库/)
})

test('自适应多轮工作台在 1366x768 与 390x844 均无横向溢出', async ({ page }) => {
  for (const viewport of [{ width: 1366, height: 768 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport)
    await openAdaptivePanel(page)
    await page.getByTestId('adaptive-run-btn').click()
    await expect(page.getByTestId('adaptive-run-card').first()).toBeVisible()

    const layout = await page.evaluate(() => ({
      pageWidth: document.documentElement.scrollWidth,
      viewportWidth: innerWidth,
    }))
    expect(layout.pageWidth, `视口 ${viewport.width}px 出现横向溢出`).toBeLessThanOrEqual(layout.viewportWidth + 2)
  }
})
