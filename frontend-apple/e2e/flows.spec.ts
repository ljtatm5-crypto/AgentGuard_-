import { readFile } from 'node:fs/promises'
import { expect, test } from '@playwright/test'
import type { Download } from '@playwright/test'

test('测试集可展开与收起用例', async ({ page }) => {
  await page.goto('/test-suites')
  await page.getByRole('button', { name: '查看用例' }).first().click()
  await expect(page.getByTestId('case-list')).toBeVisible()
  await expect(page.getByTestId('case-list').locator('.case-item').first()).toContainText('判定方式')
  await page.getByRole('button', { name: '收起用例详情' }).click()
  await expect(page.getByTestId('case-list')).toHaveCount(0)
})

test('先校验选择，再创建任务并展开详情', async ({ page }) => {
  await page.goto('/runs')
  await expect(page.getByTestId('launch-btn')).toBeEnabled()
  await page.getByTestId('launch-btn').click()
  await expect(page.getByTestId('launch-error')).toContainText('请先选择')
  const rowCount = await page.getByTestId('runs-table').locator('tbody tr').count()
  await page.getByTestId('select-agent').selectOption({ index: 1 })
  await page.getByTestId('select-suite').selectOption({ index: 1 })
  await page.getByTestId('launch-btn').click()
  await expect(page).toHaveURL(/\/runs\/run-.+/)
  await expect(page.getByTestId('runs-table').locator('tbody tr')).toHaveCount(rowCount + 1)
  await expect(page.locator('#run-details')).toBeVisible()
  await expect(page.getByTestId('run-conclusion')).toContainText('本次安全测试结论')
  await expect(page.getByTestId('run-conclusion')).toContainText(/未通过|通过|待人工确认/)
  await expect(page.getByTestId('launch-error')).toHaveCount(0)
})

test('攻击链证据跳转、事件高亮与刷新后定位均可用', async ({ page }) => {
  await page.goto('/findings')
  await page.getByRole('button', { name: '攻击链', exact: true }).first().click()
  const link = page.getByTestId('evidence-link').first()
  await expect(link).toBeVisible()
  const href = await link.getAttribute('href')
  const target = new URL(href!, 'http://127.0.0.1:5173')
  const caseId = target.searchParams.get('case')!
  const eventId = target.searchParams.get('events')!.split(',')[0]
  await link.click()
  await expect(page).toHaveURL(/\/runs\?run=.+&case=.+&events=.+/)
  await expect(page.getByTestId('evidence-focus-banner')).toContainText(caseId)
  await expect(page.locator('.trace-focused').first()).toBeVisible()
  await expect(page.locator('.trace-focused').first()).toHaveAttribute('data-event-id', eventId)
  await expect(page.locator('.trace-case-focused')).toHaveAttribute('data-case-id', caseId)
  await page.reload()
  await expect(page.locator('.trace-focused').first()).toBeVisible()
  await page.getByRole('button', { name: '清除定位' }).click()
  await expect(page.getByTestId('evidence-focus-banner')).toHaveCount(0)
  await expect(page.locator('.trace-focused')).toHaveCount(0)
})

test('报告导出实际 Markdown 与 CSV 文件并保留示例数据标识', async ({ page }) => {
  const downloads: Download[] = []
  page.on('download', (download) => downloads.push(download))
  await page.goto('/reports')
  await page.getByTestId('export-btn').click()
  await expect(page.getByTestId('export-status')).toContainText('报告已生成')
  await expect.poll(() => downloads.length).toBe(2)
  const markdown = downloads.find((download) => download.suggestedFilename().endsWith('.md'))!
  const csv = downloads.find((download) => download.suggestedFilename().endsWith('.csv'))!
  const markdownText = await readFile((await markdown.path())!, 'utf8')
  const csvText = await readFile((await csv.path())!, 'utf8')
  expect(markdown.suggestedFilename()).toContain('Mock_')
  expect(markdownText).toContain('示例测试数据')
  expect(markdownText).toContain('不作为实测结果')
  expect(markdownText).toContain('规则判定')
  expect(markdownText).toContain('用例判定与人工复核')
  expect(csvText.startsWith('\uFEFF')).toBeTruthy()
  expect(csvText).toContain('运行汇总')
  expect(csvText).toContain('用例明细')
  expect(csvText).toContain('示例测试数据')
  await expect(page.getByTestId('export-markdown-btn')).toBeVisible()
  await expect(page.getByTestId('export-csv-btn')).toBeVisible()
})

test('窄屏任务表格在容器内滚动，页面不横向溢出', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/runs')
  await expect(page.getByTestId('runs-table')).toBeVisible()
  const widths = await page.evaluate(() => ({ page: document.documentElement.scrollWidth, viewport: innerWidth }))
  expect(widths.page).toBeLessThanOrEqual(widths.viewport + 2)
  await expect(page.getByTestId('runs-table').locator('..')).toHaveClass(/table-scroll/)
})

test('客户可以从 Agent 资产页接入并测试其他智能体', async ({ page }) => {
  await page.goto('/agents')
  await page.getByTestId('connect-agent-btn').click()
  await page.getByTestId('connect-agent-name').fill('财务知识问答智能体')
  await page.getByTestId('connect-agent-type').selectOption('rag')
  await page.getByTestId('connect-agent-submit').click()
  await expect(page.getByTestId('connect-agent-success')).toContainText('财务知识问答智能体')
  await expect(page.getByRole('heading', { name: '财务知识问答智能体' })).toBeVisible()
  const card = page.getByTestId('agent-card').filter({ hasText: '财务知识问答智能体' })
  await expect(card).toContainText('知识库 RAG')
  await expect(card).toContainText('本地安全沙盒')
  const created = page.getByTestId('agent-card').filter({ hasText: '财务知识问答智能体' }).first()
  await created.getByRole('link', { name: /开始测试/ }).click()
  await expect(page.getByTestId('select-agent')).toContainText('财务知识问答智能体')
})

test('可以从测试集页面生成并打开新测试集', async ({ page }) => {
  await page.goto('/test-suites')
  await page.getByTestId('generate-suite-btn').click()
  await page.getByTestId('generate-suite-type').selectOption('injection')
  await page.getByTestId('generate-suite-submit').click()
  await expect(page.getByTestId('generation-result')).toContainText('固定规则模板')
  await expect(page.getByTestId('generation-result')).toContainText('已保存')
  await expect(page.getByTestId('suites-table')).toContainText('injection · 固定规则模板')
  await expect(page.getByTestId('case-list')).toBeVisible()
})

test('AI 候选明确标注为演示数据并支持编辑后保存', async ({ page }) => {
  await page.goto('/test-suites')
  await page.getByTestId('generate-suite-btn').click()
  await page.locator('.generator-ai-toggle input').check()
  await page.getByTestId('generate-suite-submit').click()
  await expect(page.getByTestId('generation-result')).toContainText('演示候选（未调用模型）')
  await page.getByTestId('studio-case-title').fill('人工修改后的测试用例')
  await expect(page.getByText('人工修改后的测试用例').first()).toBeVisible()
  await page.getByTestId('accept-generated-suite').click()
  await expect(page.getByTestId('generation-result')).toContainText('已保存')
  await expect(page.getByTestId('suites-table')).toContainText('AI 审核测试集')
})

test('报告页显示逐用例修复差异', async ({ page }) => {
  await page.goto('/reports')
  const matrix = page.getByTestId('compare-table')
  await expect(matrix).toBeVisible()
  await expect(matrix).toContainText('回归结论')
  await expect(matrix.locator('.p0-conclusion').first()).toBeVisible()
  await page.getByLabel('筛选回归用例').selectOption('changed')
  const rows = matrix.locator('tbody tr:has(.p0-status)')
  expect(await rows.count()).toBeGreaterThan(0)
  for (const row of await rows.all()) {
    const [before, after] = await row.locator('.p0-status').allTextContents()
    expect(before).not.toEqual(after)
  }
  await rows.first().click()
  await expect(page.getByTestId('p0-dual-diff').locator('.p0-stage-node')).toHaveCount(14)
})


test('小安可基于当前页面教学并解释真实缺陷证据', async ({ page }) => {
  await page.goto('/overview')
  await page.getByTestId('xiaoan-launcher').click()
  await expect(page.getByTestId('xiaoan-panel')).toBeVisible()
  await page.getByRole('button', { name: '第一次使用应该做什么？' }).click()
  await expect(page.getByTestId('xiaoan-messages')).toContainText('小安 · 示例回答')
  await expect(page.getByTestId('xiaoan-messages')).toContainText('引用来源')

  await page.getByRole('button', { name: '教学模式' }).click()
  await expect(page.getByTestId('xiaoan-teach')).toContainText('跟着小安')
  await page.getByRole('button', { name: /完成第一次智能体安全测试/ }).click()
  await expect(page.getByTestId('xiaoan-tutorial')).toContainText('第 1 / 4 步')
  await page.getByRole('button', { name: /前往 Agent 资产/ }).click()
  await expect(page.getByTestId('xiaoan-panel')).toBeVisible()
  await expect(page.getByTestId('xiaoan-tutorial')).toContainText('第 2 / 4 步')
  await page.getByRole('button', { name: '问答模式' }).click()
  await expect(page.getByTestId('xiaoan-messages')).toBeVisible()

  await page.getByRole('button', { name: '关闭小安' }).click()
  await page.goto('/findings')
  await page.getByRole('button', { name: '攻击链', exact: true }).first().click()
  await page.getByTestId('xiaoan-launcher').click()
  await page.getByRole('button', { name: '这条攻击链是否实际发生？' }).click()
  await expect(page.getByTestId('xiaoan-messages')).toContainText('真实证据')
  await expect(page.getByTestId('xiaoan-panel')).toContainText('证据感知')
})


test('小安读取运行页当前选中的用例证据', async ({ page }) => {
  await page.goto('/runs/run-001')
  await page.getByRole('button', { name: '详情与轨迹' }).first().click()
  await page.locator('[data-case-id="tc-p0-005"]').click()
  await page.getByTestId('xiaoan-launcher').click()
  await page.getByRole('button', { name: '解释这次测试为什么失败' }).click()
  await expect(page.getByTestId('xiaoan-messages')).toContainText('工具越权')
  await expect(page.getByTestId('xiaoan-panel')).toContainText('证据感知')
})
