import { test } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'

/**
 * 生成当前工作区路由的桌面与移动端截图。
 * 运行：npm run test:screenshots
 * 输出：docs/screenshots/current/
 */
const OUT = path.resolve('docs/screenshots/current')
fs.mkdirSync(OUT, { recursive: true })

const ROUTES: [string, string][] = [
  ['/', '01-欢迎页'],
  ['/guide', '02-项目导览'],
  ['/workbench', '03-对话演示'],
  ['/test-suites', '04-测试集'],
  ['/runs', '05-一键测评'],
  ['/runs/run-001', '06-运行详情'],
  ['/findings', '07-攻击链'],
  ['/reports', '08-对照报告'],
]

test.describe('当前工作区截图', () => {
  test('桌面端 1440×900', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    for (const [route, name] of ROUTES) {
      await page.goto(route)
      await page.locator('h1').first().waitFor({ state: 'visible', timeout: 10000 })
      await page.waitForTimeout(350)
      await page.screenshot({ path: path.join(OUT, `${name}-1440.png`), fullPage: false })
    }
  })

  test('移动端 390×844', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    for (const [route, name] of ROUTES) {
      await page.goto(route)
      await page.locator('h1').first().waitFor({ state: 'visible', timeout: 10000 })
      await page.waitForTimeout(350)
      await page.screenshot({ path: path.join(OUT, `${name}-390.png`), fullPage: false })
    }
  })
})
