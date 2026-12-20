import { expect, test } from '@playwright/test'

/** 真实后端 API 契约冒烟：不写库，只验证公共能力与工作台壳可加载。 */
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
