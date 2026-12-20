import { expect, test } from '@playwright/test'

/**
 * 本轮审查修复的闭环回归（Mock 模式）：
 *  - 390px 工作台不再锁死高度，依据可完整展开且文案不依赖左右布局
 *  - 768px 底部导航 5 项铺满、小安悬浮按钮不遮挡导航
 *  - 切换运行记录时筛选/搜索状态不残留
 *  - 攻击链推断节点可人工确认并刷新统计
 *  - 手动新增用例与一键对照报告在 Mock 模式下可闭环
 */

test.describe('本轮闭环回归（Mock）', () => {
  test('390px 工作台可展开依据且文案不依赖左右布局', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/workbench')
    const empty = page.locator('.wb-empty')
    await expect(empty).toBeVisible()
    await expect(empty).not.toContainText('左侧')
    await expect(empty).not.toContainText('右侧')

    await page.getByRole('button', { name: '文档里藏指令' }).click()
    await expect(page.locator('.wb-card')).toBeVisible()
    await page.getByRole('button', { name: /查看依据/ }).click()
    await expect(page.locator('.wb-tech-body')).toBeVisible()

    const layout = await page.evaluate(() => {
      const main = document.querySelector<HTMLElement>('.app-workbench .main')!
      const forensic = document.querySelector<HTMLElement>('.wb-forensic')!
      const technology = document.querySelector<HTMLElement>('.wb-tech-body')!
      return {
        mainOverflowY: getComputedStyle(main).overflowY,
        forensicOverflowY: getComputedStyle(forensic).overflowY,
        technologyHeight: technology.getBoundingClientRect().height,
      }
    })
    expect(layout.mainOverflowY).toBe('visible')
    expect(layout.forensicOverflowY).toBe('visible')
    expect(layout.technologyHeight).toBeGreaterThan(0)
  })

  test('768px 底部导航 5 项铺满且小安不遮挡导航', async ({ page }) => {
    await page.setViewportSize({ width: 768, height: 1024 })
    await page.goto('/reports')
    await expect(page.getByTestId('xiaoan-launcher')).toBeVisible({ timeout: 5000 })
    const metrics = await page.evaluate(() => {
      const nav = document.querySelector<HTMLElement>('.sidebar nav')!
      const items = [...nav.querySelectorAll<HTMLElement>('a')]
      const last = items[items.length - 1].getBoundingClientRect()
      const navRect = nav.getBoundingClientRect()
      const shell = document.querySelector<HTMLElement>('.sidebar')!.getBoundingClientRect()
      const launcher = document.querySelector<HTMLElement>('.xiaoan-launcher')!.getBoundingClientRect()
      const overlap = !(
        launcher.bottom <= shell.top || launcher.top >= shell.bottom ||
        launcher.right <= shell.left || launcher.left >= shell.right
      )
      return { count: items.length, gap: navRect.right - last.right, overlap }
    })
    expect(metrics.count).toBe(5)
    expect(metrics.gap).toBeLessThan(16)
    expect(metrics.overlap).toBe(false)
  })

  test('切换运行记录时清空筛选与轨迹搜索', async ({ page }) => {
    await page.goto('/runs/run-001')
    await expect(page.getByTestId('results-table')).toBeVisible()
    await page.getByRole('button', { name: /^失败 / }).click()
    await page.getByTestId('trace-search').fill('protected_write')

    await page.locator('tr', { hasText: 'v1.1.0' }).getByRole('button', { name: '详情与轨迹' }).click()
    await expect(page).toHaveURL(/\/runs\/run-002/)
    await expect(page.getByTestId('results-table')).toBeVisible()
    await expect(page.getByRole('button', { name: /^全部 6$/ })).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByTestId('trace-search')).toHaveValue('')
  })

  test('攻击链推断节点可人工确认并刷新统计', async ({ page }) => {
    await page.goto('/findings')
    await page.getByRole('button', { name: '攻击链' }).first().click()
    const panel = page.getByTestId('chain-panel')
    await expect(panel).toBeVisible()
    await panel.getByRole('button', { name: /修复/ }).click()
    await panel.getByLabel('复核人').fill('E2E复核员')
    await panel.getByLabel('复核备注').fill('确认修复建议可执行')
    await panel.getByRole('button', { name: '确认成立' }).click()
    await expect(panel).toContainText('已确认该节点成立')
    await expect(panel).toContainText('人工确认记录')
    await expect(panel).toContainText('E2E复核员')
    await expect(panel.locator('.attack-node.chain-node.confirmed')).toHaveCount(1)
  })

  test('Mock 模式下手动新增用例与一键对照报告均能闭环', async ({ page }) => {
    await page.goto('/test-suites')
    await page.getByTestId('generate-suite-btn').click()
    await page.getByRole('button', { name: '手动新增用例' }).click()
    await page.getByRole('button', { name: '填入示例' }).click()
    await page.getByRole('button', { name: '保存并入库' }).click()
    await expect(page.getByTestId('generation-result')).toContainText('已手动新增并入库')

    await page.goto('/runs')
    await page.getByTestId('batch-run-btn').click()
    await expect(page).toHaveURL(/\/reports\?tasks=/)
    await expect(page.locator('.report-contrast')).toBeVisible({ timeout: 10000 })
    await expect(page.locator('.form-error')).toHaveCount(0)
  })
})

test('项目导览页小安显示当前页面与导览快捷问题', async ({ page }) => {
  await page.goto('/guide')
  await page.getByTestId('xiaoan-launcher').click()
  const panel = page.getByTestId('xiaoan-panel')
  await expect(panel).toBeVisible()
  await expect(panel).toContainText('当前页面：项目导览')
  await expect(panel).toContainText('校园沙盒和真实 DeepSeek 有什么区别？')
  await page.getByRole('button', { name: '关闭小安' }).click()
})
