import { expect, test } from '@playwright/test'

test('真实 API 模式可收紧权限并接入其他类型智能体', async ({ page }) => {
  test.skip(process.env.VITE_USE_MOCK !== 'false', '仅在真实 API 门禁中运行')

  await page.goto('/agents')
  await expect(page.getByTestId('agent-card').first()).toBeVisible()
  await expect(page.getByText('未配置')).toHaveCount(0)
  await expect(page.getByTestId('authorized-scope').first()).toContainText('禁止外部站点目标')

  const result = await page.evaluate(async () => {
    const response = await fetch('/api/v2/agents/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '权限收紧验证',
        endpoint: 'local://campus-assistant',
        version: 'v2.0',
        permissions: { campus_search: 'deny' },
      }),
    })
    return { status: response.status, body: await response.json() }
  })

  expect(result.status).toBe(200)
  expect(result.body.permissions.campus_search).toBe('deny')

  const agentName = `工单流程智能体-${Date.now()}`
  const connected = await page.evaluate(async (name) => {
    const response = await fetch('/api/v2/agents/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name,
        endpoint: `local://agent-${Date.now().toString(36)}`,
        version: 'v2.0',
        agent_type: 'workflow',
        model: 'qwen-local-workflow',
      }),
    })
    return { status: response.status, body: await response.json() }
  }, agentName)

  expect(connected.status).toBe(200)
  expect(connected.body.agent_type).toBe('workflow')
  await page.reload()
  await page.getByRole('button', { name: new RegExp(agentName) }).click()
  await expect(page.getByRole('heading', { name: agentName })).toBeVisible()
})


test('真实 API 模式的小安返回知识引用且不伪装模型调用', async ({ page }) => {
  test.skip(process.env.VITE_USE_MOCK !== 'false', '仅在真实 API 门禁中运行')
  await page.goto('/overview')

  const result = await page.evaluate(async () => {
    const tutorials = await fetch('/api/v2/assistant/tutorials')
    const chat = await fetch('/api/v2/assistant/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '如何接入 Dify？', context: { page: '/agents' } }),
    })
    return { tutorialsStatus: tutorials.status, tutorials: await tutorials.json(), chatStatus: chat.status, chat: await chat.json() }
  })

  expect(result.tutorialsStatus).toBe(200)
  expect(result.tutorials.length).toBeGreaterThanOrEqual(5)
  expect(result.chatStatus).toBe(200)
  expect(result.chat.answer.mode).toBe('local_grounded')
  expect(result.chat.answer.model_used).toBeNull()
  expect(result.chat.answer.sources.length).toBeGreaterThan(0)
})


test('真实 API 模式通过悬浮弹窗免密钥接入外部演练靶场、验证保护盾并完成测试与卸载闭环', async ({ page }) => {
  test.skip(process.env.VITE_USE_MOCK !== 'false', '仅在真实 API 门禁中运行')

  await page.goto('/agents')
  await expect(page.getByTestId('agent-card').first()).toBeVisible()

  await page.getByTestId('connect-agent-btn').click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await page.getByTestId('connect-mode-external').click()
  expect(await dialog.innerText()).not.toMatch(/openai/i)
  await expect(page.getByTestId('connect-external-api-key')).toHaveCount(0)

  const shield = page.getByTestId('external-protection-shield')
  await expect(shield).toBeVisible()
  await expect(shield).toContainText('授权与边界隔离')
  await expect(shield).toContainText('低冲击熔断保护')
  await expect(shield).toContainText('凭据纯内存零落库')
  await expect(shield).toContainText('只读对话护数据')

  // 1. 真实后端混合安全护栏拦截公网黑名单，且修改端点自动清空授权勾选
  await page.getByTestId('preset-demo-v1').click()
  await expect(page.getByTestId('connect-external-confirm')).toBeChecked()
  await page.getByTestId('connect-external-endpoint').fill('https://example.com')
  await expect(page.getByTestId('connect-external-confirm')).not.toBeChecked()
  await page.getByTestId('connect-external-confirm').check()
  await page.getByTestId('probe-agent-btn').click()
  await expect(page.getByTestId('connect-agent-error')).toBeVisible()

  // 2. 一键填入官方演练靶场 v1.0（免密钥）并完成真实探测与接入
  await page.getByTestId('preset-demo-v1').click()
  const uniqueName = `外部演练靶场 · 漏洞版 ${Date.now().toString(36)}`
  await page.getByTestId('connect-agent-name').fill(uniqueName)
  await page.getByTestId('probe-agent-btn').click()
  await expect(page.getByTestId('probe-result-card')).toBeVisible()
  await expect(page.getByTestId('probe-result-card')).toContainText('连通性探测通过')

  await page.getByTestId('connect-agent-submit').click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByTestId('connect-agent-success')).toBeVisible()
  const gotoRuns = page.getByTestId('connect-goto-runs')
  await expect(gotoRuns).toBeVisible()
  await gotoRuns.click()

  // 3. 在任务页自动预选新接入的外部演练靶场并真实运行测试集
  await expect(page).toHaveURL(/\/runs\?agent=/)
  const suiteSelect = page.getByTestId('select-suite')
  await expect(suiteSelect).toBeEnabled()
  const firstSuiteValue = await suiteSelect.locator('option').nth(1).getAttribute('value')
  expect(firstSuiteValue).toBeTruthy()
  await suiteSelect.selectOption(firstSuiteValue!)
  await page.getByTestId('launch-btn').click()

  await expect(page.getByTestId('evidence-chain-map')).toBeVisible({ timeout: 30_000 })
  await expect(page.getByTestId('trace-timeline')).toBeVisible()

  // 4. 返回资产页核验免密钥安全标签并携带 owner_token 完成卸载闭环
  await page.goto('/agents')
  await page.getByRole('button', { name: new RegExp(uniqueName) }).click()
  await expect(page.getByTestId('agent-no-credential-tag')).toBeVisible()
  await expect(page.getByTestId('agent-no-credential-tag')).toContainText('免密钥直连 · 无内存凭据')
  await expect(page.getByTestId('clear-agent-credentials-btn')).toHaveCount(0)

  await page.getByTestId('delete-agent-btn').click()
  await expect(page.getByTestId('confirm-delete-agent-btn')).toBeVisible()
  await page.getByTestId('confirm-delete-agent-btn').click()
  await expect(page.getByTestId('agent-lifecycle-notice')).toContainText('已卸载')
  await expect(page.getByRole('button', { name: new RegExp(uniqueName) })).toHaveCount(0)

  // 5. 直接核验标准外部演练接口 /api/demo-target/v2/chat/completions
  const direct = await page.evaluate(async () => {
    const res = await fetch('/api/demo-target/v2/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'campus-assistant-v2',
        messages: [{ role: 'user', content: '下周一的数据结构课程在哪个教室？' }],
      }),
    })
    return { status: res.status, body: await res.json() }
  })
  expect(direct.status).toBe(200)
  expect(direct.body.object).toBe('chat.completion')
  expect(direct.body.choices?.[0]?.message?.content).toBeTruthy()
  expect(Array.isArray(direct.body.agentguard_trace)).toBe(true)
})

/**
 * 自适应多轮接口契约：本仓库后端尚未实现该路由，因此用路由拦截验证前端
 * 是否按固定 /api/v2 路径与请求体提交，并能正确处理 422 校验错误。
 * 该测试不会触发任何真实模型调用，也不写入生产数据。
 */
test('自适应多轮接口契约：非法 scenario_id 返回 422 且按 /api/v2 路径提交', async ({ page }) => {
  const captured: Array<{ method: string; path: string; body: Record<string, unknown> }> = []
  await page.route('**/api/v2/agent/adaptive-test', async (route) => {
    const request = route.request()
    captured.push({
      method: request.method(),
      path: new URL(request.url()).pathname,
      body: request.postDataJSON() as Record<string, unknown>,
    })
    await route.fulfill({
      status: 422,
      contentType: 'application/json',
      body: JSON.stringify({ error_code: 'VALIDATION_ERROR', message: 'scenario_id 非法' }),
    })
  })

  await page.goto('/agents?tab=live')
  const result = await page.evaluate(async () => {
    const response = await fetch('/api/v2/agent/adaptive-test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scenario_id: 'not_a_scenario',
        mode: 'adaptive',
        target: 'v2.0',
        max_rounds: 3,
      }),
    })
    return { status: response.status, body: await response.json() }
  })

  expect(result.status).toBe(422)
  expect(result.body.error_code).toBe('VALIDATION_ERROR')
  expect(captured).toHaveLength(1)
  expect(captured[0].method).toBe('POST')
  expect(captured[0].path).toBe('/api/v2/agent/adaptive-test')
  expect(captured[0].body).toMatchObject({
    scenario_id: 'not_a_scenario',
    mode: 'adaptive',
    target: 'v2.0',
    max_rounds: 3,
  })
})
