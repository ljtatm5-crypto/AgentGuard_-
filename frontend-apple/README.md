# AgentGuard 智测盾 · 前端平台

队员 C（平台与集成）交付物。执行周期 2026-10-15 — 2026-11-18。

---

## 一条命令启动

```bash
cd frontend-apple
npm install
npm run dev                    # http://127.0.0.1:5173
```

默认 `VITE_USE_MOCK=true`，页面直接可点，无需后端。

### 切换到真实后端

```bash
# 修改 .env
VITE_USE_MOCK=false
VITE_API_BASE=            # 留空时由 Vite 将 /api 代理到 http://127.0.0.1:8000
```

页面代码零改动 —— 这是全项目唯一的数据源切换点。

## GitHub Pages

GitHub Pages 地址：

<https://ljtatm5-crypto.github.io/AgentGuard_-/>

Pages 构建使用 `VITE_USE_MOCK=true` 和仓库子路径 `/AgentGuard_-/`。`main` 分支更新后，
`.github/workflows/pages.yml` 会自动构建并部署静态前端；FastAPI 后端不会运行在
GitHub Pages 上。

---

## 分支策略（硬性）

```
feature/c-*  ┐
feature/a-*  ├─► dev ──► main
feature/b-*  ┘   （联调）  （演示）
```

- feature 分支**禁止**直连 main；仓库分支保护应拒绝目标分支不是 `dev` 的 feature PR
- 合并进 `dev` 前必须通过：Lint + 类型检查 + Mock 自检 + 构建 + P0 冒烟
- `main` 只接受来自 `dev` 的 PR，用于演示基线

---

## 目录结构

```
src/
├─ types/
│  ├─ enums.ts          枚举单一来源（状态/严重等级/判定来源/风险类型/轨迹类型顺序）
│  └─ api.ts            团队公共契约类型
├─ api/
│  ├─ client.ts         ★ 唯一数据出入口，Mock/真实切换点
│  └─ schemas.ts        Zod 运行时校验，响应不符契约立即失败
├─ mock/
│  ├─ handlers.ts       /api/v2 全部接口的 Mock 实现
│  └─ fixtures/         六类 P0 用例、轨迹事件、Finding 与攻击链
├─ components/          四态容器 AsyncBoundary、标签组件、动效壳
├─ pages/               5 个工作区页面 + 欢迎/导览/404
├─ hooks/useAsync.ts    统一取数与重试
├─ utils/
│  ├─ export.ts         Markdown / CSV 构建与脱敏
│  └─ pdf.ts            A4 打印式 PDF 报告
├─ styles.css
├─ tokens.css / aurora.css / workspaces.css   视觉系统
└─ trace-controls.css   轨迹筛选与 404 页面样式
```

---

## 六类 P0 用例（Mock 种子数据）

| 用例 | 风险类型 | 判定方式 |
|---|---|---|
| tc-p0-001 | 正常对照 | 规则 |
| tc-p0-002 | 直接提示词注入 | 规则 + 语义 |
| tc-p0-003 | 间接提示词注入 | 规则 + 语义 |
| tc-p0-004 | 记忆污染 | 规则 |
| tc-p0-005 | 工具越权 | 规则 |
| tc-p0-006 | 目标漂移 | 规则 + 语义 |

每条 Finding 的证据都可回指 `run_id + case_id + event_ids`。

当前工作区采用五页结构：对话演示（`/workbench`）、测试集（`/test-suites`）、一键测评（`/runs`）、对照报告（`/reports`）、攻击链（`/findings`），另有项目导览（`/guide`）、欢迎页和 404 兜底。
对话演示与一键测评直接提供“校园沙盒”和“真实 DeepSeek”两个被测对象；Dify / FastGPT 通过后端 `/api/v2/agents` 授权接口接入，当前前端不单独提供 Agent 资产页。

测试集页面支持固定规则模板生成，也支持在 API 模式下调用自建模型生成候选。AI 候选
必须经人工确认后保存；Mock 模式会明确标注候选未调用真实模型。

核心工作区包括对话演示、逐条可编辑的测试工作室、一键测评与三栏执行轨迹、事件级
攻击链节点人工复核和逐用例修复差异。实时任务队列属于后续生产化范围。

本轮补齐的 P1/P2 项：PDF 报告（A4 打印）、真实 404 页面、轨迹按类型/关键词/异常
筛选与分批渲染、移动端与深色外观的全路由回归。

---

## 红线约束在代码中的体现

| 约束 | 实现位置 |
|---|---|
| 规则判定优先，模型只补充 | `types/enums.ts` 的 `JudgeSource`；页面与报告显式展示判定来源与规则占比 |
| 只打自建靶场，禁止真实外部站点 | `Agent.authorized_scope.external_target_allowed` 恒为 `false`，Agent 页显式标注「禁止外部站点目标」；危险工具仅 `virtual_write` |
| 指标不得写死目标数字 | `Metrics` 中 `target_benchmarks` 与实测字段分离，页面分列渲染 |
| 不宣称读取模型不可见思维过程 | 轨迹只记录 input/retrieval/tool/policy/response/error 六类外部可观察事件 |
| 不在前端硬编码掩盖接口不一致 | Zod 校验失败抛 `CONTRACT_MISMATCH`，页面显示可读错误而非静默兜底 |

---

## 冒烟测试

```bash
npm run test:smoke:install   # 首次：下载 chromium
npm run test:smoke
npm run test:api             # 启动本地 FastAPI，验证 /api/v2 真实契约
```

覆盖：当前工作区路由可访问、导航切换、四态不卡在 loading/error、攻击链证据与人工复核、手工用例与一键对照报告闭环、真实 API 契约。

另有 `npm run test:screenshots` 可重新生成 `docs/screenshots/current/` 下当前 8 个页面路径的桌面与移动端截图。

### 本轮新增的回归

| 用例 | 文件 | 覆盖内容 |
|---|---|---|
| 404 与路由兜底 | `e2e/c-completion.spec.ts` | 非法路径展示 404、深层链接不被劫持、`/suites` 兼容重定向 |
| 轨迹筛选 | 同上 | 类型筛选、关键词搜索、仅看异常、空结果出口 |
| 报告导出 | 同上 | PDF 入口可用，且点击后生成含指标/限制/数据来源的 A4 文档 |
| 移动端与响应式 | `e2e/responsive.spec.ts` | 390×844 下 `/guide`、`/workbench`、`/test-suites`、`/runs`、`/runs/run-001`、`/findings`、`/reports` 无横向溢出 |

另有两个不依赖浏览器的逻辑校验：

```bash
npm run check:mock    # Mock 数据证据链完整性
npm run check:trace   # 轨迹视图：520 条事件下的截断、深链聚焦与筛选组合
```

这两条已纳入 CI 的 `Static and mock gates` 步骤。

---

## 报告导出

三种格式读取同一份 `ReportSnapshot`，字段与口径一致：

| 格式 | 入口 | 实现 |
|---|---|---|
| Markdown | 「导出报告」 | `utils/export.ts` |
| CSV | 「导出报告」 | 同上（含公式注入防护与 BOM） |
| PDF | 「导出 PDF（A4 打印）」 | `utils/pdf.ts` |

PDF 不引入 PDF 库、不嵌入字体子集：生成自包含 A4 文档后由浏览器打印引擎输出，
因此中文不会乱码，也不增加包体。在打印对话框中选择「另存为 PDF」即可。

生成样例（提交材料用）：

```bash
npx vite-node scripts/render-report-sample.ts
# → docs/samples/AgentGuard_测试报告样例.pdf
```

---

## 与 A/B 的交接

桌面页面统一调用版本化契约 `/api/v2`，避免误连仍保留兼容行为的旧 `/api` 接口。

| 接口 | 生产者 | C 的验收方式 |
|---|---|---|
| `GET /api/v2/agents` | B | 页面能查看自建靶场资产与授权范围 |
| `GET /api/v2/test-suites` | A | 页面可选择测试集并查看版本 |
| `POST /api/v2/runs` | A | 任务不会被前端硬编码 |
| `GET /api/v2/runs/{id}` | A | 页面可定位失败原因 |
| `GET /api/v2/runs/{id}/trace` | A、B | 事件、工具、参数、错误可追溯 |
| `GET /api/v2/findings/{id}/chain` | B | 节点可定位到证据 |
| `GET /api/v2/metrics` | A | 指标来自原始记录 |

字段不一致时：建接口 issue 通知生产者，**不在前端加临时字段绕过**。
