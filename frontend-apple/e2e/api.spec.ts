import { expect, test } from '@playwright/test'

/** 真实后端 API 契约冒烟，使用测试启动器创建的隔离临时库。 */
test('真实后端 capabilities 与工作台页面可访问', async ({ page }) => {
  const response = await page.request.get('/api/v2/capabilities')
  expect(response.status()).toBe(200)
  const capabilities = await response.json()
  expect(capabilities.public_read).toBe(true)
  expect(typeof capabilities.xiaoan_enabled).toBe('boolean')

  await page.goto('/workbench')
  await expect(page.getByTestId('workbench')).toBeVisible()
  await expect(page.locator('h1')).toContainText('测试对话')
})

test('跨页复用整轮请求，证据失败时可重试，导出不逐个读取任务', async ({ page }) => {
  test.skip(!process.env.AGENTGUARD_TEST_DATABASE_URL?.includes('agentguard-'), '仅在隔离测试库运行')
  const ids = []
  for (const agent_version of ['v1.0', 'v2.0']) {
    const response = await page.request.post('/api/v2/workbench/batch', {
      data: { agent_version, target: 'campus', contrast_id: 'report-batch-test' },
    })
    expect(response.ok()).toBeTruthy()
    ids.push((await response.json()).run.task_id)
  }
  const requests: URL[] = []
  page.on('request', request => {
    const url = new URL(request.url())
    if (url.pathname.startsWith('/api/v2/')) requests.push(url)
  })
  await page.route('**/api/v2/runs/batch?*', route => route.fulfill({
    status: 400, json: { error_code: 'TEST_ERROR', message: '测试读取失败' },
  }), { times: 1 })
  await page.goto('/reports')
  await page.getByRole('alert').getByRole('button', { name: '重试' }).click()
  await expect(page.locator('.report-metric-value')).toHaveCount(5)
  for (const path of ['findings', 'runs', 'reports']) {
    await page.locator(`a[href="/${path}"]:visible`).first().click()
    if (path === 'reports') await expect(page.locator('.report-metric-value')).toHaveCount(5)
    else await expect(page.getByTestId(`${path}-table`)).toBeVisible()
  }
  const download = page.waitForEvent('download')
  await page.getByTestId('export-markdown-btn').click()
  await download
  const batches = requests.filter(url => url.pathname === '/api/v2/runs/batch')
  expect(batches.map(url => url.searchParams.get('evidence'))).toEqual(['true', 'true', 'false'])
  for (const url of batches) expect(url.searchParams.get('task_ids')?.split(',').sort()).toEqual([...ids].sort())
  expect(requests.filter(url => url.pathname === '/api/v2/runs')).toHaveLength(1)
  expect(requests.filter(url => url.pathname.startsWith('/api/v2/runs/'))).toHaveLength(3)
})
