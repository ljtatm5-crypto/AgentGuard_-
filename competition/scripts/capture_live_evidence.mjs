import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const repo = process.cwd();
const base = (process.env.AGENTGUARD_FRONTEND_URL || 'https://agent-guard-kohl.vercel.app').replace(/\/$/, '');
const evidenceRoot = process.env.AGENTGUARD_EVIDENCE_DIR
  ? path.resolve(process.env.AGENTGUARD_EVIDENCE_DIR)
  : path.join(repo, 'competition/04_运行证据');
const outDir = path.join(evidenceRoot, '页面截图');
fs.mkdirSync(outDir, { recursive: true });
const playwrightPath = pathToFileURL(path.join(repo, 'frontend-apple/node_modules/playwright/index.mjs')).href;
const { chromium } = await import(playwrightPath);

// 当前工作区路由（与 frontend-apple/src/App.tsx 保持一致）。
const routes = [
  ['/guide', /规则链/, '生产环境项目导览.png'],
  ['/workbench', /测试对话/, '生产环境对话演示.png'],
  ['/test-suites', /测试集/, '生产环境测试集.png'],
  ['/runs', /测评/, '生产环境运行记录.png'],
  ['/findings', /攻击链/, '生产环境缺陷证据.png'],
  ['/reports', /对照报告/, '生产环境报告.png'],
];
const checks = [];
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 });
  const consoleErrors = [];
  page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
  page.on('pageerror', err => consoleErrors.push(err.message));
  for (const [route, headingPattern, screenshot] of routes) {
    const response = await page.goto(base + route, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.locator('h1').first().waitFor({ state: 'visible', timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(600);
    const body = await page.locator('body').innerText();
    const h1 = await page.locator('h1').first().innerText().catch(() => '');
    const notFound = body.includes('没有找到这个页面');
    const ok = response?.status() === 200 && body.length > 50 && !notFound && headingPattern.test(h1);
    await page.screenshot({ path: path.join(outDir, screenshot), fullPage: false });
    checks.push({ route, status: response?.status() ?? null, ok, heading: h1.replace(/\s+/g, ' ').slice(0, 80), body_chars: body.length, title: await page.title(), screenshot });
  }
  fs.writeFileSync(path.join(evidenceRoot, 'live_frontend_verification.json'), JSON.stringify({
    generated_at: new Date().toISOString(),
    base_url: base,
    checks,
    console_errors: consoleErrors,
    status: checks.every(item => item.ok) && consoleErrors.length === 0 ? 'PASS' : 'FAIL',
  }, null, 2), 'utf8');
  console.log(JSON.stringify({ checks, console_errors: consoleErrors }, null, 2));
  if (!checks.every(item => item.ok) || consoleErrors.length > 0) process.exitCode = 1;
} finally {
  await browser.close();
}
