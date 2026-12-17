import { expect, test } from '@playwright/test'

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

const NAV_ROUTES = ['/agents', '/test-suites', '/reports', '/findings'].map(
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
  for (const secondary of [
    { path: '/overview', testId: 'secondary-nav-总览', breadcrumb: '总览' },
    { path: '/runs', testId: 'secondary-nav-任务记录', breadcrumb: '任务记录' },
    { path: '/settings', testId: 'secondary-nav-设置', breadcrumb: '设置' },
  ]) {
    await page.getByTestId(secondary.testId).click()
    await expect(page).toHaveURL(new RegExp(`${secondary.path}$`))
    await expect(page.getByTestId(secondary.testId)).toHaveClass(/active/)
    await expect(page.locator('.breadcrumb span')).toHaveText(secondary.breadcrumb)
    await expect(page).toHaveTitle(new RegExp(`^${secondary.breadcrumb} · AgentGuard`))
  }
  await page.goto('/runs/run-001')
  await expect(page.getByTestId('secondary-nav-任务记录')).toHaveClass(/active/)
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
  await expect(page.getByTestId('nav-Agent 工作台')).toBeVisible()
  await expect(page.getByTestId('nav-测试集')).toBeVisible()
  await expect(page.getByTestId('nav-对照评测')).toBeVisible()
  await expect(page.getByTestId('nav-攻击链路')).toBeVisible()
  await expect(page.locator('.sidebar-bottom')).toBeHidden()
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
  expect(layout.count).toBe(4)
  expect(layout.testIds).toEqual(['nav-Agent 工作台', 'nav-测试集', 'nav-对照评测', 'nav-攻击链路'])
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

test('外部 OpenAI 兼容接入支持悬浮弹窗、免 Key 预设、黑名单拦截与入库跳转', async ({ page }) => {
  await page.goto('/agents')
  await expect(page.getByTestId('external-target-count')).toContainText('0')

  // 0. 悬浮模态弹窗打开与 Esc 关闭
  await page.getByTestId('connect-agent-btn').click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await expect(dialog).toHaveAttribute('aria-modal', 'true')
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)

  // 重新打开并切换到外部 HTTP / OpenAI 兼容模式，默认免填 Key
  await page.getByTestId('connect-agent-btn').click()
  await expect(dialog).toBeVisible()
  await page.getByTestId('connect-mode-external').click()
  await expect(page.getByTestId('connect-external-api-key')).toHaveCount(0)
  await expect(page.getByTestId('connect-advanced-auth')).not.toHaveAttribute('open', '')

  // 1. 公网黑名单站点探测必须被拦截
  await page.getByTestId('connect-external-endpoint').fill('https://example.com')
  await page.getByTestId('probe-agent-btn').click()
  await expect(page.getByTestId('connect-agent-error')).toBeVisible()
  await expect(page.getByTestId('connect-agent-error')).toContainText('黑名单')

  // 2. 一键填入官方演练靶场 v1.0 并测试连通性
  await page.getByTestId('preset-demo-v1').click()
  await expect(page.getByTestId('connect-agent-name')).toHaveValue('外部演练靶场 · 漏洞版')
  await expect(page.getByTestId('connect-external-endpoint')).toHaveValue('demo-target://v1')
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
  await expect(gotoRuns).toHaveAttribute('href', /\/runs\?agent=agt-ext-/)
  await expect(page.getByTestId('authorized-scope')).toContainText('受控外部接口（黑名单与 SSRF 已防护）')
})
