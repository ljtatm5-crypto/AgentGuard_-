import { expect, test } from '@playwright/test'

/**
 * 移动端全路由回归。
 * 断言两件事：页面不产生横向溢出、标题可见（说明渲染成功而非空白）。
 */

const ROUTES = [
  { path: '/guide', title: /规则链/ },
  { path: '/workbench', title: /测试对话/ },
  { path: '/test-suites', title: /校园安全测试集|测试集/ },
  { path: '/runs', title: /一键安全测评|测评/ },
  { path: '/runs/run-001', title: /一键安全测评|测评/ },
  { path: '/findings', title: /攻击链与缺陷|攻击链/ },
  { path: '/reports', title: /对照报告/ },
]

test.describe('390×844 移动端', () => {
  test.use({ viewport: { width: 390, height: 844 } })

  for (const route of ROUTES) {
    test(`${route.path} 无横向溢出`, async ({ page }) => {
      await page.goto(route.path)
      await expect(page.locator('h1').first()).toBeVisible()
      await expect(page.locator('h1').first()).toContainText(route.title)

      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      )
      expect(overflow, `${route.path} 横向溢出 ${overflow}px`).toBeLessThanOrEqual(1)
    })
  }
})

test('小安在移动端使用全屏面板且不产生横向溢出', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/reports')
  await page.getByTestId('xiaoan-launcher').click()
  await expect(page.getByTestId('xiaoan-panel')).toBeVisible()
  const layout = await page.evaluate(() => {
    const panel = document.querySelector<HTMLElement>('[data-testid="xiaoan-panel"]')!
    return { width: Math.round(panel.getBoundingClientRect().width), overflow: document.documentElement.scrollWidth - innerWidth }
  })
  expect(layout.width).toBeGreaterThanOrEqual(388)
  expect(layout.overflow).toBeLessThanOrEqual(1)
  await page.getByRole('button', { name: '关闭小安' }).click()
})
